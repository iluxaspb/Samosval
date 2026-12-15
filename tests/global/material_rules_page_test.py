#!/usr/bin/env python3
"""Аудит 106, №41: исполняемая регрессионная проверка помощника страниц.

Проверяет БЕЗ БРАУЗЕРА и БЕЗ СЕРВЕРА:
  * сам помощник tests/global/material_rules_page.py на синтетических
    страницах и деревьях исходников (вставка, внешний тег, старый inline без
    правил, неверный порядок, подмена дерева, отсутствующий файл, повторный
    тег, готовая страница);
  * все девять реальных source_page() из штатных сценариев: обычная страница
    без тега, страница с уже существующим внешним тегом (после сборки),
    старый источник без правил через --from;
  * запуск из другого cwd с путём к сценарию/помощнику как при запуске
    скриптом (без вызова main и без браузера).

Сценарии импортируются по пути через importlib; их main() не вызывается.
"""
import contextlib
import importlib.util
import io
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import material_rules_page as helper  # noqa: E402

SCENARIOS = (
    ("line-touch-targets", "tests/global/line-touch-targets-browser.py"),
    ("line-caption-size", "tests/global/line-caption-size-browser.py"),
    ("log-buttons", "tests/global/log-buttons-browser.py"),
    ("focus-return", "tests/global/focus-return-browser.py"),
    ("paper-sticky-truck", "tests/global/paper-sticky-truck-browser.py"),
    ("paper-scroll-hint", "tests/global/paper-scroll-hint-browser.py"),
    ("paper-viewer-zoom-restore", "tests/global/paper-viewer-zoom-restore-browser.py"),
    ("material-modal", "tests/direction/material-modal-browser.py"),
    ("report-edit-material", "tests/direction/report-edit-material-browser.py"),
)

DIR_TAG_RE = re.compile(
    r'<script[^>]*src="\./working-test/build/[0-9a-f]+/direction-ui\.js"[^>]*></script>')
DIR_TAG = '<script src="./working-test/build/c3bb9118f4f6e033/direction-ui.js"></script>'
RULES_TAG = helper.RULES_TAG
NEW_INLINE = ("<script>\nfunction materialRulesAt(root){return root;}\n"
              "function directionKey(d){return d;}\n</script>")
OLD_INLINE = ("<script>\nfunction normalizeMaterialName(v){return v;}\n"
              "function directionKey(d){return d;}\n</script>")
INLINE_RULES_MARK = "var MATERIAL_MAX = 40;"
REAL_RULES = (ROOT / "working-test" / "tabel-v2" / "material-rules.js").read_text(encoding="utf-8")
# Встроенная копия — настоящий файл правил: помощник ставит в страницу именно
# его, и опознаётся она по хвосту инициализации, а не по имени функции.
INLINE_RULES = "<script>\n" + REAL_RULES + "\n</script>\n"


def page(*parts):
    return ("<!doctype html><html><head>\n" + "\n".join(parts)
            + "\n</head><body></body></html>\n")


def load_scenario(name, rel):
    path = ROOT / rel
    spec = importlib.util.spec_from_file_location("qa41_scenario_" + name.replace("-", "_"), path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def make_tree(tmp, direction_body=None, rules_body=None):
    """Дерево вида tmp/working-test/source (+ рядом tabel-v2 при rules_body)."""
    wt = Path(tmp) / "working-test"
    src = wt / "source"
    (src / "features").mkdir(parents=True, exist_ok=True)
    (src / "styles").mkdir(parents=True, exist_ok=True)
    (src / "features" / "direction-ui.js").write_text(
        direction_body if direction_body is not None
        else "function materialRulesAt(root){return root;}\nfunction directionKey(){}\n",
        encoding="utf-8")
    (src / "styles" / "style-04.css").write_text("body{color:#000}\n", encoding="utf-8")
    if rules_body is not None:
        (wt / "tabel-v2").mkdir(parents=True, exist_ok=True)
        (wt / "tabel-v2" / "material-rules.js").write_text(rules_body, encoding="utf-8")
    # page_root — корень страницы (как ROOT сценария), а не каталог working-test:
    # `ensure` ищет в нём `working-test/tabel-v2/material-rules.js`.
    return src, Path(tmp)


def replace_direction_tag(html, inline_body):
    tag = DIR_TAG_RE.search(html)
    if not tag:
        raise AssertionError("в тестовой странице нет тега direction-ui")
    return html.replace(tag.group(0), inline_body, 1)


def assert_exit(testcase, func, needle):
    with testcase.assertRaises(SystemExit) as caught:
        func()
    text = str(caught.exception)
    testcase.assertIn(needle, text)
    return text


class HelperTest(unittest.TestCase):
    def test_insert_before_inline_new_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            src, wt = make_tree(tmp, rules_body=REAL_RULES)
            html = page(DIR_TAG)
            out, mode = helper.ensure(html, src, wt)
            self.assertEqual(mode, "вставлены")
            self.assertNotIn(RULES_TAG, out)
            rules_at = out.index(INLINE_RULES_MARK)
            inline = replace_direction_tag(out, NEW_INLINE)
            self.assertLess(rules_at, inline.index("function materialRulesAt"))
            self.assertEqual(helper.verify(inline, "t"), "правила перед Линией")

    def test_external_tag_before_direction_after_inline_replacement(self):
        """Дефект приёмки: ensure проходит по внешнему тегу, затем source_page
        заменяет direction-ui на inline — verify обязан видеть внешний тег."""
        with tempfile.TemporaryDirectory() as tmp:
            src, wt = make_tree(tmp, rules_body=REAL_RULES)
            # Страница «после сборки»: тег правил уже стоит до модуля Линии.
            html = page(RULES_TAG, DIR_TAG)
            out, mode = helper.ensure(html, src, wt)
            self.assertEqual(mode, "тег уже есть")
            self.assertEqual(out, html, "готовая страница не должна меняться")
            inline = replace_direction_tag(out, NEW_INLINE)
            self.assertEqual(helper.verify(inline, "t"), "правила перед Линией")

    def test_external_tag_same_bytes_other_path_passes(self):
        with tempfile.TemporaryDirectory() as tmp:
            src, wt = make_tree(tmp, rules_body=REAL_RULES)
            served = wt / "working-test" / "tabel-v2" / "material-rules.js"
            self.assertTrue(served.is_file())
            out, mode = helper.ensure(page(RULES_TAG, DIR_TAG), src, wt)
            self.assertEqual(mode, "тег уже есть")
            self.assertEqual(out, page(RULES_TAG, DIR_TAG))

    def test_old_source_without_rules_file_and_external_tag(self):
        with tempfile.TemporaryDirectory() as tmp:
            src, wt = make_tree(tmp, direction_body="function directionKey(){}\n")
            self.assertFalse((wt / "tabel-v2" / "material-rules.js").exists())
            html = page(RULES_TAG, DIR_TAG)
            out, mode = helper.ensure(html, src, wt)
            self.assertEqual(mode, "тег уже есть")
            inline = replace_direction_tag(out, OLD_INLINE)
            # Тег уже стоит в странице — правило видно, даже если старому
            # исходнику оно не нужно.
            self.assertEqual(helper.verify(inline, "t"), "правила перед Линией")

    def test_old_source_without_rules_file_and_without_tag(self):
        with tempfile.TemporaryDirectory() as tmp:
            src, wt = make_tree(tmp, direction_body="function directionKey(){}\n")
            html = page(DIR_TAG)
            out, mode = helper.ensure(html, src, wt)
            self.assertEqual(mode, "не нужны: исходник без общих правил")
            self.assertEqual(out, html)
            inline = replace_direction_tag(out, OLD_INLINE)
            self.assertEqual(helper.verify(inline, "t"),
                             "не требуются: исходник без общих правил")

    def test_wrong_order_tag_after_module(self):
        with tempfile.TemporaryDirectory() as tmp:
            src, wt = make_tree(tmp, rules_body=REAL_RULES)
            assert_exit(self, lambda: helper.ensure(page(DIR_TAG, RULES_TAG), src, wt),
                        "после модуля Линии")
            # verify тоже ловит внешний тег после inline-модуля
            html = page(NEW_INLINE, RULES_TAG)
            assert_exit(self, lambda: helper.verify(html, "t"), "после модуля Линии")
            # и встроенные правила после inline-модуля
            html = page(NEW_INLINE, INLINE_RULES)
            assert_exit(self, lambda: helper.verify(html, "t"), "после модуля Линии")

    def test_tree_substitution_external_tag(self):
        """Страница отдаёт правила одного дерева, исходники взяты из другого."""
        with tempfile.TemporaryDirectory() as tmp:
            src, wt = make_tree(tmp, rules_body=REAL_RULES)
            other, _ = make_tree(str(Path(tmp) / "other"),
                                 rules_body="/* другое дерево */\n" + REAL_RULES)
            html = page(RULES_TAG, DIR_TAG)
            assert_exit(self, lambda: helper.ensure(html, other, wt),
                        "смешала бы два дерева")

    def test_missing_rules_file_new_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            src, wt = make_tree(tmp, rules_body=None)
            assert_exit(self, lambda: helper.ensure(page(DIR_TAG), src, wt),
                        "нет общих правил материала")
            # внешний тег есть, но в дереве исходников файла правил нет
            assert_exit(self, lambda: helper.ensure(page(RULES_TAG, DIR_TAG), src, wt),
                        "нет общих правил материала")

    def test_repeated_tag_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            src, wt = make_tree(tmp, rules_body=REAL_RULES)
            html = page(RULES_TAG, RULES_TAG, DIR_TAG)
            assert_exit(self, lambda: helper.ensure(html, src, wt), "повторяется")
            assert_exit(self, lambda: helper.verify(html, "t"), "повторяется")

    def test_ready_page_built(self):
        with tempfile.TemporaryDirectory() as tmp:
            src, wt = make_tree(tmp, rules_body=REAL_RULES)
            html = page(RULES_TAG, DIR_TAG)
            out, mode = helper.ensure(html, src, wt)
            self.assertEqual(mode, "тег уже есть")
            self.assertEqual(out, html)
            self.assertEqual(helper.verify(html, "t"), "тег перед Линией")
            # старая собранная страница без тега: правил не требует
            old = page(DIR_TAG)
            self.assertEqual(helper.verify(old, "t"),
                             "не требуются: исходник без общих правил")

    def test_no_module_tag(self):
        with tempfile.TemporaryDirectory() as tmp:
            src, wt = make_tree(tmp, rules_body=REAL_RULES)
            assert_exit(self, lambda: helper.ensure(page("<html></html>"), src, wt),
                        "не найден тег модуля direction-ui")
            assert_exit(self, lambda: helper.verify(page("<html></html>"), "t"),
                        "нет модуля Линии")

    def test_duplicate_external_and_inline_rules_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            src, wt = make_tree(tmp, rules_body=REAL_RULES)
            html = page(RULES_TAG, INLINE_RULES, DIR_TAG)
            assert_exit(self, lambda: helper.ensure(html, src, wt), "задвоена")


class RealScenariosTest(unittest.TestCase):
    @staticmethod
    def _html(result):
        return result if isinstance(result, str) else result[0]

    def test_nine_real_source_page_without_browser(self):
        for name, rel in SCENARIOS:
            with self.subTest(scenario=name):
                module = load_scenario(name, rel)
                buf = io.StringIO()
                with contextlib.redirect_stdout(buf):
                    result = module.source_page()
                html = self._html(result)
                out = buf.getvalue()
                self.assertIn("ПРАВИЛА МАТЕРИАЛА: вставлены, правила перед Линией", out)
                self.assertNotIn(RULES_TAG, html)
                self.assertIn(INLINE_RULES_MARK, html)
                self.assertLess(html.index(INLINE_RULES_MARK),
                                html.index("function materialRulesAt"))
                self.assertEqual(helper.verify(html, name), "правила перед Линией")

    def test_nine_real_source_page_with_external_tag(self):
        real_index = (ROOT / "index-working-test.html").read_text(encoding="utf-8")
        tag = DIR_TAG_RE.search(real_index)
        self.assertIsNotNone(tag)
        with_rules = real_index[:tag.start()] + RULES_TAG + "\n" + real_index[tag.start():]
        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            (tmp_root / "working-test" / "tabel-v2").mkdir(parents=True)
            shutil.copyfile(ROOT / "working-test" / "tabel-v2" / "material-rules.js",
                            tmp_root / "working-test" / "tabel-v2" / "material-rules.js")
            (tmp_root / "index-working-test.html").write_text(with_rules, encoding="utf-8")
            for name, rel in SCENARIOS:
                with self.subTest(scenario=name):
                    module = load_scenario(name, rel)
                    old_root = module.ROOT
                    module.ROOT = tmp_root
                    buf = io.StringIO()
                    try:
                        with contextlib.redirect_stdout(buf):
                            result = module.source_page()
                    finally:
                        module.ROOT = old_root
                    html = self._html(result)
                    out = buf.getvalue()
                    self.assertIn("ПРАВИЛА МАТЕРИАЛА: тег уже есть, правила перед Линией", out)
                    self.assertEqual(html.count(RULES_TAG), 1)
                    self.assertLess(html.index(RULES_TAG), html.index("function materialRulesAt"))
                    self.assertEqual(helper.verify(html, name), "правила перед Линией")

    def test_old_source_via_from_without_rules(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            old_src = tmp_root / "working-test" / "source"
            shutil.copytree(ROOT / "working-test" / "source", old_src)
            direction = old_src / "features" / "direction-ui.js"
            body = direction.read_text(encoding="utf-8")
            self.assertIn("materialRulesAt", body)
            body = body.replace("materialRulesAt", "rulesLocatorOld")
            self.assertNotIn("materialRulesAt", body)
            self.assertIn("function directionKey", body)
            direction.write_text(body, encoding="utf-8")
            # рядом с old_src нет tabel-v2/material-rules.js — старому источнику он не нужен
            self.assertFalse((tmp_root / "working-test" / "tabel-v2" / "material-rules.js").exists())
            for name, rel in (
                ("log-buttons", "tests/global/log-buttons-browser.py"),
                ("paper-sticky-truck", "tests/global/paper-sticky-truck-browser.py"),
            ):
                with self.subTest(scenario=name):
                    module = load_scenario(name, rel)
                    buf = io.StringIO()
                    with contextlib.redirect_stdout(buf):
                        result = module.source_page(str(old_src))
                    html = self._html(result)
                    out = buf.getvalue()
                    self.assertIn("ПРАВИЛА МАТЕРИАЛА: не нужны: исходник без общих правил, "
                                  "не требуются: исходник без общих правил", out)
                    self.assertNotIn("function materialRulesAt", html)
                    self.assertNotIn(INLINE_RULES_MARK, html)
                    self.assertIn("function directionKey", html)
                    self.assertEqual(helper.verify(html, name),
                                     "не требуются: исходник без общих правил")

    def test_import_and_source_page_from_other_cwd(self):
        """Путь сценария/помощника не зависит от cwd (как при запуске скрипта)."""
        code = (
            "import importlib.util, pathlib, sys\n"
            "global_dir = pathlib.Path(%r)\n"
            "sys.path.insert(0, str(global_dir))\n"
            "import material_rules_page as helper\n"
            "spec = importlib.util.spec_from_file_location('qa41_cwd_scn', pathlib.Path(%r))\n"
            "mod = importlib.util.module_from_spec(spec)\n"
            "spec.loader.exec_module(mod)\n"
            "res = mod.source_page()\n"
            "html = res if isinstance(res, str) else res[0]\n"
            "assert helper.verify(html, 'cwd') == 'правила перед Линией'\n"
            "print('CWD_OK')\n"
        ) % (str(HERE), str(ROOT / "tests" / "direction" / "material-modal-browser.py"))
        with tempfile.TemporaryDirectory() as cwd:
            run = subprocess.run([sys.executable, "-c", code], cwd=cwd,
                                 capture_output=True, text=True, timeout=120)
        self.assertEqual(run.returncode, 0, run.stderr[-1500:])
        self.assertIn("CWD_OK", run.stdout)


if __name__ == "__main__":
    unittest.main(verbosity=2)
