#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Регрессия: в итоговой разметке --source ровно одна копия back-layer.

Аудит 106. Проверки back-layer-browser.py и focus-return-browser.py собирают
страницу в памяти из исходников (--source). Модуль features/back-layer.js
подставляется inline, а в собранной index-working-test.html уже есть тег
`<script id="test-back-layer" src="./working-test/build/<build>/back-layer.js">`.
Если старый тег не убрать, на странице оказываются две копии: внешняя из
сборки и inline из исходника — id дублируется, код исполняется дважды.

Проверка не открывает браузер: только сборка страницы в памяти и сверка
разметки, порядка и байтов исходника. Запуск:
    python3 tests/global/source-back-layer-single-inline.py
"""

import hashlib
import importlib.util
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SRC = ROOT / "working-test" / "source" / "features" / "back-layer.js"
BUILT_TAG = re.compile(r'<script[^>]*\bsrc="\./working-test/build/[0-9a-f]+/back-layer\.js"[^>]*>')
OPEN_TAG = re.compile(r'<script[^>]*\bid="test-back-layer"[^>]*>')

CASES = (
    ("back-layer", ROOT / "tests/global/back-layer-browser.py"),
    ("focus-return", ROOT / "tests/global/focus-return-browser.py"),
)


def load_page(script):
    """Загрузить сборщик страницы из проверки, не запуская её main()."""
    spec = importlib.util.spec_from_file_location("case_" + script.stem.replace("-", "_"), script)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module.source_page


def body_of(page, open_tag):
    """Содержимое inline-скрипта после открывающего тега без обрамляющих
    переводов строки, которые добавляет inline_script()."""
    start = open_tag.end()
    end = page.find("</script>", start)
    return page[start:end].strip("\n")


def main():
    failures = []
    source_text = SRC.read_text(encoding="utf-8").strip("\n")
    source_sha = hashlib.sha256(source_text.encode("utf-8")).hexdigest()
    for label, script in CASES:
        page, _digests, missing = load_page(script)()
        if missing:
            failures.append("%s: пропущены модули %r" % (label, missing))
        built = BUILT_TAG.findall(page)
        if built:
            failures.append("%s: осталась внешняя копия из сборки: %s" % (label, built[0]))
        tags = list(OPEN_TAG.finditer(page))
        if len(tags) != 1:
            failures.append("%s: ожидался один inline back-layer, найдено %d" % (label, len(tags)))
            continue
        open_tag = tags[0].group(0)
        if "src=" in open_tag:
            failures.append("%s: у inline back-layer остался src: %s" % (label, open_tag))
        body = body_of(page, tags[0])
        sha = hashlib.sha256(body.encode("utf-8")).hexdigest()
        if body != source_text:
            failures.append("%s: inline back-layer не совпал с исходником "
                            "(sha256 %s != %s)" % (label, sha[:16], source_sha[:16]))
        # Штатное место: inline-блок стоит там, где был тег сборки, а не
        # в конце страницы. Часть модулей тоже подставлена inline, поэтому
        # сверяется относительный порядок оставшихся ссылок на сборку.
        pattern = r'<script[^>]*\bsrc="\./working-test/build/[0-9a-f]+/([a-z0-9-]+)\.js"'
        expected_all = re.findall(pattern, (ROOT / "index-working-test.html").read_text(encoding="utf-8"))
        if "back-layer" not in expected_all:
            failures.append("%s: в index-working-test.html нет тега back-layer" % label)
            continue
        before = expected_all[:expected_all.index("back-layer")]
        after = expected_all[expected_all.index("back-layer") + 1:]
        remaining = re.findall(pattern, page)
        if [n for n in remaining if n not in before] != [n for n in after if n in remaining]:
            failures.append("%s: порядок остальных модулей изменился" % label)
        # Соседи inline-блока: ближайшая оставшаяся ссылка до и после него.
        pos = tags[0].start()
        left = [m for m in re.finditer(pattern, page) if m.start() < pos]
        right = [m for m in re.finditer(pattern, page) if m.start() > pos]
        left_name = left[-1].group(1) if left else None
        right_name = right[0].group(1) if right else None
        want_left = [n for n in before if n in remaining]
        want_right = [n for n in after if n in remaining]
        if left_name != (want_left[-1] if want_left else None):
            failures.append("%s: back-layer встал не после %r, а после %r"
                            % (label, want_left[-1] if want_left else None, left_name))
        if right_name != (want_right[0] if want_right else None):
            failures.append("%s: back-layer встал не перед %r, а перед %r"
                            % (label, want_right[0] if want_right else None, right_name))
        if page.count('id="test-back-layer"') != 1:
            failures.append("%s: id test-back-layer встречается %d раз"
                            % (label, page.count('id="test-back-layer"')))
        print("%s: inline копий %d, внешних %d, sha256 %s" % (label, len(tags), len(built), sha[:16]))

    if failures:
        for item in failures:
            print("FAIL: " + item)
        return 1
    print("GREEN: единственный inline back-layer из исходника в штатном месте")
    return 0


if __name__ == "__main__":
    sys.exit(main())