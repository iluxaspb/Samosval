#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Регрессия: в итоговой разметке --source ровно одна копия back-layer.

Аудит 106. Проверки back-layer-browser.py и focus-return-browser.py собирают
страницу в памяти из исходников (--source). Модуль features/back-layer.js
подставляется inline, а в собранной index-working-test.html уже есть тег
`<script id="test-back-layer" src="./working-test/build/<build>/back-layer.js">`.
Если старый тег не убрать, на странице оказываются две копии: внешняя из
сборки и inline из исходника — id дублируется, код исполняется дважды.

Второй дефект той же сборки: теги-заглушки отложенных групп
(`<script type="text/plain" data-wt-lazy="…">`) подменялись тем же text/plain,
но с телом и без src. Браузер такое не исполняет, а загрузчик по нажатию
создаёт скрипт с element.src, которого уже нет: группа не грузилась вовсе, и
«История версий» не открывалась (`#releaseHistoryDialog[open]` — таймаут).
Теперь тело отложенной группы стенд отдаёт по своему адресу, а заглушка
сохраняет type, id, группу и место в разметке.

Проверка не открывает браузер: только сборка страницы в памяти и сверка
разметки, порядка и байтов исходника. Запуск:
    python3 tests/global/source-back-layer-single-inline.py
"""

import hashlib
import importlib.util
import json
import re
import shutil
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SRC = ROOT / "working-test" / "source" / "features" / "back-layer.js"
BUILT_TAG = re.compile(r'<script[^>]*\bsrc="\./working-test/build/[0-9a-f]+/back-layer\.js"[^>]*>')
OPEN_TAG = re.compile(r'<script[^>]*\bid="test-back-layer"[^>]*>')
APP = ROOT / "working-test"
SOURCE = APP / "source"
PAGE = ROOT / "index-working-test.html"
LAZY_RE = re.compile(r'<script\b([^>]*\bdata-wt-lazy="([^"]+)"[^>]*)>(.*?)</script>', re.S | re.I)
ATTR_RE = re.compile(r'([-\w]+)="([^"]*)"')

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


def lazy_tags(html):
    """Список (атрибуты, тело) для каждого тега-заглушки в порядке разметки."""
    return [({k.lower(): v for k, v in ATTR_RE.findall(m.group(1))}, m.group(3))
            for m in LAZY_RE.finditer(html)]


def spec_modules():
    spec = json.loads((APP / "modules.json").read_text(encoding="utf-8"))
    return [m for m in spec.get("modules", []) if m.get("kind") == "script"]


def module_body(module, root):
    root = Path(root)
    if module.get("parts"):
        out = []
        for part in module["parts"]:
            if "text" in part:
                out.append(part["text"])
            else:
                out.append((root / part["source"]).read_text(encoding="utf-8"))
        return "".join(out)
    return "".join((root / p).read_text(encoding="utf-8") for p in module.get("sources") or [])


def known_groups(modules):
    """Группы, которые действительно есть в разметке: модули и внешние файлы.

    В комментарии загрузчика остаётся пояснительный пример
    `<script type="text/plain" data-wt-lazy="…">` без src — это не группа.
    """
    groups = set()
    for module in modules:
        groups.update(re.findall(r'data-wt-lazy="([^"]+)"', module.get("attributes") or ""))
    for attrs, _body in lazy_tags(PAGE.read_text(encoding="utf-8")):
        if attrs.get("src"):
            groups.add(attrs.get("data-wt-lazy", ""))
    return groups


def module_for(attrs, modules):
    """Модуль этого тега: по id в атрибутах, иначе единственный в своей группе."""
    tag_id = attrs.get("id", "")
    if tag_id:
        found = [m for m in modules if ('id="%s"' % tag_id) in (m.get("attributes") or "")]
        if len(found) == 1:
            return found[0], ""
        return None, "id %r не найден в modules.json" % tag_id
    group = attrs.get("data-wt-lazy", "")
    found = [m for m in modules
             if ('data-wt-lazy="%s"' % group) in (m.get("attributes") or "")
             and 'id="' not in (m.get("attributes") or "")]
    if len(found) == 1:
        return found[0], ""
    return None, "в группе %r подходящих модулей %d" % (group, len(found))


def asset_hash(lazy_assets, src, root):
    """sha256 тела по src: либо ассет стенда, либо файл исходников под root."""
    for key in (src, src.lstrip("./"), "./" + src.lstrip("/")):
        if key in lazy_assets:
            raw = lazy_assets[key]
            raw = raw.encode("utf-8") if isinstance(raw, str) else raw
            return hashlib.sha256(raw).hexdigest()
    if src.startswith("./"):
        candidate = Path(root) / src[2:]
        if candidate.is_file():
            return hashlib.sha256(candidate.read_bytes()).hexdigest()
    return None


def check_lazy(page, lazy_assets, label, failures):
    """Ленивые группы в собранной странице: заглушки целы и грузятся по запросу."""
    modules = spec_modules()
    groups = known_groups(modules)
    real = [(a, b) for a, b in lazy_tags(PAGE.read_text(encoding="utf-8"))
            if a.get("data-wt-lazy") in groups]
    built = [(a, b) for a, b in lazy_tags(page) if a.get("data-wt-lazy") in groups]
    if len(built) != len(real):
        failures.append("%s: ленивых тегов %d вместо %d" % (label, len(built), len(real)))
        return
    order = [(a.get("data-wt-lazy"), a.get("id")) for a, _b in built]
    want = [(a.get("data-wt-lazy"), a.get("id")) for a, _b in real]
    if order != want:
        failures.append("%s: порядок, группы или id ленивых тегов изменились: %r != %r"
                        % (label, order, want))
    for index, (attrs, body) in enumerate(built):
        tag = attrs.get("id") or "%s#%d" % (attrs.get("data-wt-lazy"), index)
        head = "%s: %s" % (label, tag)
        if attrs.get("type") != "text/plain":
            failures.append("%s: тег не заглушка text/plain: %r" % (head, attrs.get("type")))
        if body.strip():
            failures.append("%s: код модуля подставлен в заглушку — исполнится сразу" % head)
        src = attrs.get("src", "")
        if not src:
            failures.append("%s: у заглушки нет src — группа не загрузится по нажатию" % head)
            continue
        if "working-test/build" in src:
            failures.append("%s: src ведёт в старую сборку: %s" % (head, src))
            continue
        module, why = module_for(attrs, modules)
        if module is None:
            # Внешний файл (например html2pdf группы export): src уже настоящий.
            candidate = (ROOT / src[2:]) if src.startswith("./") else None
            if candidate is None or not candidate.is_file():
                failures.append("%s: src не обслуживается стендом: %s (%s)" % (head, src, why))
            continue
        expected = hashlib.sha256(module_body(module, SOURCE).encode("utf-8")).hexdigest()
        if asset_hash(lazy_assets, src, SOURCE) != expected:
            failures.append("%s: src %r отдаёт не исходники модуля" % (head, src))


def check_from_copy(load_page, failures):
    """--from <копия>: заглушка обязана отдавать исходники копии, не дерева."""
    tmp = Path(tempfile.mkdtemp(prefix="p33-inline-", dir="/tmp/opencode"))
    try:
        shutil.copy2(APP / "modules.json", tmp / "modules.json")
        shutil.copytree(SOURCE / "styles", tmp / "styles", dirs_exist_ok=True)
        history = [m for m in spec_modules() if m["name"] == "release-history"][0]
        rel = Path(history["sources"][0])
        target = tmp / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text((SOURCE / rel).read_text(encoding="utf-8") + "\n// p33-from-marker\n",
                          encoding="utf-8")
        result = load_page(CASES[0][1])(str(tmp))
        page = result[0]
        lazy_assets = result[3] if len(result) > 3 else {}
        tags = [a for a, _b in lazy_tags(page) if a.get("data-wt-lazy") == "history"]
        if len(tags) != 1:
            failures.append("from: ожидался один тег history, найдено %d" % len(tags))
            return
        expected = hashlib.sha256(target.read_bytes()).hexdigest()
        if asset_hash(lazy_assets, tags[0].get("src", ""), tmp) != expected:
            failures.append("from: история берётся не из копии (src=%r)" % tags[0].get("src", ""))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def main():
    failures = []
    source_text = SRC.read_text(encoding="utf-8").strip("\n")
    source_sha = hashlib.sha256(source_text.encode("utf-8")).hexdigest()
    for label, script in CASES:
        result = load_page(script)()
        if len(result) > 3:
            page, _digests, missing, lazy_assets = result
        else:
            # Старый стенд не отдаёт тела отложенных групп вовсе.
            page, _digests, missing = result
            lazy_assets = {}
            failures.append("%s: source_page не отдаёт тело отложенной группы" % label)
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
        check_lazy(page, lazy_assets, label, failures)
        print("%s: inline копий %d, внешних %d, sha256 %s" % (label, len(tags), len(built), sha[:16]))

    check_from_copy(load_page, failures)

    if failures:
        for item in failures:
            print("FAIL: " + item)
        return 1
    print("GREEN: единственный inline back-layer из исходника в штатном месте, "
          "ленивые группы грузятся только по запросу")
    return 0


if __name__ == "__main__":
    sys.exit(main())