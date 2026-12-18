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
import os
import re
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest
from html.parser import HTMLParser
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


class _NoComments(HTMLParser):
    """Пересобрать страницу, выбросив только настоящие HTML-комментарии.

    Разбор идёт по правилам HTML, а не по тексту: внутри `<script>`/`<style>`
    браузер комментариев не ищет, поэтому `'<!--'` и `'-->'` там — обычные
    строки скрипта, и код между ними исполняется. Голый regex `<!--.*?-->`
    такие строки принимал за комментарий и вместе с ними скрывал настоящий
    код (проверено RED-случаем: имя правил между литералами исчезало, и
    проверка молча проходила). Теги и атрибуты возвращаются исходным текстом,
    содержимое скриптов сохраняется целиком.
    """

    def __init__(self):
        super().__init__(convert_charrefs=False)
        self.parts = []

    def handle_starttag(self, tag, attrs):
        self.parts.append(self.get_starttag_text())

    def handle_startendtag(self, tag, attrs):
        self.parts.append(self.get_starttag_text())

    def handle_endtag(self, tag):
        self.parts.append("</%s>" % tag)

    def handle_data(self, data):
        self.parts.append(data)

    def handle_entityref(self, name):
        self.parts.append("&%s;" % name)

    def handle_charref(self, name):
        self.parts.append("&#%s;" % name)

    def handle_decl(self, decl):
        self.parts.append("<!%s>" % decl)

    def handle_pi(self, data):
        self.parts.append("<?%s>" % data)

    def unknown_decl(self, data):
        self.parts.append("<![%s]>" % data)

    def handle_comment(self, data):
        """Единственное, что выбрасываем: браузер комментарий не исполняет."""
        self.parts.append("")


def without_html_comments(html):
    """Страница без HTML-комментариев — только то, что браузер исполняет.

    В собранной странице (index-working-test.html с 1.17.107) над тегом правил
    стоит пояснительный комментарий, и в нём по-человечески назван общий
    объект `SamosvalMaterialRules`. Комментарий ничего не загружает, поэтому
    проверка «правил на странице нет» не должна спотыкаться о его текст:
    иначе она краснеет на каждом `--from` со старым самодостаточным исходником,
    хотя тег снят и правил на странице действительно нет.
    """
    parser = _NoComments()
    parser.feed(html)
    parser.close()
    return "".join(parser.parts)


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
            self.assertEqual(mode, "не нужны: исходник без общих правил")
            # Чужой внешний тег из готовой страницы убран: старый
            # самодостаточный потребитель не должен грузить material-rules.js.
            self.assertNotIn(RULES_TAG, out)
            self.assertNotIn("material-rules.js", out)
            inline = replace_direction_tag(out, OLD_INLINE)
            self.assertEqual(helper.verify(inline, "t"),
                             "не требуются: исходник без общих правил")

    def test_old_source_with_external_tag_after_module_not_hidden(self):
        with tempfile.TemporaryDirectory() as tmp:
            src, wt = make_tree(tmp, direction_body="function directionKey(){}\n")
            html = page(DIR_TAG, RULES_TAG)
            assert_exit(self, lambda: helper.ensure(html, src, wt),
                        "после модуля Линии")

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
            assert_exit(self, lambda: helper.verify(html, "t"), "задвоена")

    def test_verify_rejects_new_inline_without_rules(self):
        """Новый inline-модуль Линии без правил — не старый самодостаточный.

        `verify` обязан отличить его по `materialRulesAt` и отказать: иначе
        страница нового кода доходила бы до браузера без зависимости.
        """
        assert_exit(self, lambda: helper.verify(page(NEW_INLINE), "t"),
                    "нет общих правил материала для нового модуля Линии")

    def test_verify_accepts_old_inline_without_rules(self):
        self.assertEqual(helper.verify(page(OLD_INLINE), "t"),
                         "не требуются: исходник без общих правил")

    def test_comment_text_is_not_rules(self):
        """Позитивный контроль: пояснение в комментарии — не правила.

        В сборке 1.17.107 над тегом стоит комментарий с именем общего объекта.
        Комментарий не исполняется, поэтому страница без правил проходит, а
        сам комментарий из вида проверки исчезает.
        """
        html = page("<!-- №41: общие правила, SamosvalMaterialRules готов -->", DIR_TAG)
        view = without_html_comments(html)
        self.assertNotIn("SamosvalMaterialRules", view)
        self.assertNotIn("<!--", view)
        self.assertIn(DIR_TAG, view)

    def test_script_strings_do_not_hide_rules(self):
        """Негативный контроль: '<!--' и '-->' в строках скрипта не комментарий.

        Такой приём сокрытия JS от древних браузеров держит код обычными
        литералами. Голый regex вырезал его вместе с «комментарием» и скрывал
        утечку правил; разбор HTML обязан сохранить скрипт и показать имя.
        """
        html = page("<script>\nvar open='<!--';\nvar rules='SamosvalMaterialRules';\n"
                    "var close='-->';\n</script>", DIR_TAG)
        view = without_html_comments(html)
        self.assertIn("var open='<!--';", view)
        self.assertIn("var close='-->';", view)
        self.assertIn("SamosvalMaterialRules", view)


FROM_SCENARIOS = tuple(
    item for item in SCENARIOS
    if item[0] in {"log-buttons", "focus-return", "paper-sticky-truck",
                   "paper-scroll-hint", "paper-viewer-zoom-restore"})


OLD_DIRECTION_UI_SHA = "95e8a62c71eaee06377a8d5d726adcb5722de0ca"


def old_consumer_body():
    """Настоящий старый `direction-ui.js` до выноса правил в общий файл.

    Старая версия самодостаточна: у неё свои `normalizeMaterialName`,
    `normalizeDestination` и `MATERIAL_MAX`, поэтому `material-rules.js` ей не
    нужен. Переименование одной функции в текущем файле такой потребитель не
    моделирует — зависимость остаётся. Версия берётся по полному SHA из
    константы, и этот SHA обязан быть достижим по истории HEAD: ссылка на
    объект, который есть только в отдельной рабочей копии, проверку не
    заменяет.
    """
    rel = "working-test/source/features/direction-ui.js"
    run = subprocess.run(["git", "-C", str(ROOT), "show",
                          OLD_DIRECTION_UI_SHA + ":" + rel],
                         capture_output=True, text=True, timeout=60)
    if run.returncode != 0:
        raise AssertionError("не удалось взять старый direction-ui.js из %s: %s"
                             % (OLD_DIRECTION_UI_SHA, run.stderr[-800:]))
    return run.stdout


def index_with_tag_count(html, count):
    """Копия index с нужным числом тегов, не скрывая дубль и неверный порядок."""
    if count not in (0, 1):
        raise AssertionError("нужно 0 или 1 тега, запрошено %r" % (count,))
    tag = DIR_TAG_RE.search(html)
    if not tag:
        raise AssertionError("в index нет тега direction-ui")
    tags = html.count(RULES_TAG)
    if tags > 1:
        raise AssertionError("в index уже %d тега правил — дубль не скрываю" % tags)
    if tags == 1 and html.index(RULES_TAG) > tag.start():
        raise AssertionError("тег правил стоит после Линии — порядок не скрываю")
    if count == 0:
        return html.replace(RULES_TAG, "", 1) if tags else html
    if tags:
        return html
    return html[:tag.start()] + RULES_TAG + "\n" + html[tag.start():]


def make_page_root(root, tag_count):
    root = Path(root)
    html = index_with_tag_count(
        (ROOT / "index-working-test.html").read_text(encoding="utf-8"), tag_count)
    (root / "working-test" / "tabel-v2").mkdir(parents=True, exist_ok=True)
    shutil.copyfile(ROOT / "working-test" / "tabel-v2" / "material-rules.js",
                    root / "working-test" / "tabel-v2" / "material-rules.js")
    (root / "index-working-test.html").write_text(html, encoding="utf-8")
    return root


def run_source_page(module, page_root, *args):
    old_root = module.ROOT
    module.ROOT = page_root
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf):
            result = module.source_page(*args)
    finally:
        module.ROOT = old_root
    return result, buf.getvalue()


def copy_source(dest, rules_body=None):
    dest = Path(dest)
    shutil.copytree(ROOT / "working-test" / "source", dest)
    if rules_body is not None:
        rules = dest.parent / "tabel-v2" / "material-rules.js"
        rules.parent.mkdir(parents=True, exist_ok=True)
        rules.write_text(rules_body, encoding="utf-8")
    return dest


class RealScenariosTest(unittest.TestCase):
    @staticmethod
    def _html(result):
        return result if isinstance(result, str) else result[0]

    def test_index_copy_rejects_duplicate_and_wrong_order(self):
        real = (ROOT / "index-working-test.html").read_text(encoding="utf-8")
        zero = index_with_tag_count(real, 0)
        one = index_with_tag_count(real, 1)
        tag = DIR_TAG_RE.search(zero)
        self.assertIsNotNone(tag)
        self.assertEqual(zero.count(RULES_TAG), 0)
        self.assertEqual(one.count(RULES_TAG), 1)
        one_tag = DIR_TAG_RE.search(one)
        self.assertIsNotNone(one_tag)
        self.assertLess(one.index(RULES_TAG), one_tag.start())
        duplicate = zero[:tag.start()] + RULES_TAG + "\n" + RULES_TAG + "\n" + zero[tag.start():]
        with self.assertRaises(AssertionError):
            index_with_tag_count(duplicate, 0)
        wrong_order = zero[:tag.end()] + "\n" + RULES_TAG + zero[tag.end():]
        with self.assertRaises(AssertionError):
            index_with_tag_count(wrong_order, 0)

    def test_nine_real_source_page_zero_tag_copy(self):
        with tempfile.TemporaryDirectory() as tmp:
            page_root = make_page_root(Path(tmp) / "page", 0)
            for name, rel in SCENARIOS:
                with self.subTest(scenario=name):
                    module = load_scenario(name, rel)
                    result, out = run_source_page(module, page_root)
                    html = self._html(result)
                    self.assertIn("ПРАВИЛА МАТЕРИАЛА: вставлены, правила перед Линией", out)
                    self.assertNotIn(RULES_TAG, html)
                    self.assertEqual(len(helper.RULES_MARK.findall(html)), 1)
                    self.assertEqual(html.count(INLINE_RULES_MARK), 1)
                    self.assertLess(html.index(INLINE_RULES_MARK),
                                    html.index("function materialRulesAt"))
                    self.assertEqual(helper.verify(html, name), "правила перед Линией")

    def test_nine_real_source_page_one_tag_copy(self):
        with tempfile.TemporaryDirectory() as tmp:
            page_root = make_page_root(Path(tmp) / "page", 1)
            for name, rel in SCENARIOS:
                with self.subTest(scenario=name):
                    module = load_scenario(name, rel)
                    result, out = run_source_page(module, page_root)
                    html = self._html(result)
                    self.assertIn("ПРАВИЛА МАТЕРИАЛА: тег уже есть, правила перед Линией", out)
                    self.assertEqual(html.count(RULES_TAG), 1)
                    self.assertEqual(len(helper.RULES_MARK.findall(html)), 0)
                    self.assertNotIn(INLINE_RULES_MARK, html)
                    self.assertLess(html.index(RULES_TAG),
                                    html.index("function materialRulesAt"))
                    self.assertEqual(helper.verify(html, name), "правила перед Линией")

    def test_old_self_contained_source_via_from_removes_foreign_tag(self):
        old_body = old_consumer_body()
        self.assertNotIn("materialRulesAt", old_body)
        self.assertNotIn("SamosvalMaterialRules", old_body)
        self.assertIn("function normalizeMaterialName", old_body)
        self.assertIn("var MATERIAL_MAX = 40;", old_body)
        self.assertIn("function directionKey", old_body)
        with tempfile.TemporaryDirectory() as tmp:
            page_root = make_page_root(Path(tmp) / "page", 1)
            old_src = copy_source(Path(tmp) / "old" / "working-test" / "source")
            (old_src / "features" / "direction-ui.js").write_text(old_body, encoding="utf-8")
            self.assertFalse((old_src.parent / "tabel-v2" / "material-rules.js").exists())
            for name, rel in FROM_SCENARIOS:
                with self.subTest(scenario=name):
                    module = load_scenario(name, rel)
                    result, out = run_source_page(module, page_root, str(old_src))
                    html = self._html(result)
                    self.assertIn("ПРАВИЛА МАТЕРИАЛА: не нужны: исходник без общих правил, "
                                  "не требуются: исходник без общих правил", out)
                    self.assertNotIn(RULES_TAG, html)
                    self.assertIsNone(helper.RULES_MARK.search(html))
                    self.assertNotIn("materialRulesAt", html)
                    self.assertNotIn("SamosvalMaterialRules", without_html_comments(html))
                    self.assertIn("function normalizeMaterialName", html)
                    self.assertIn("function directionKey", html)
                    self.assertEqual(helper.verify(html, name),
                                     "не требуются: исходник без общих правил")

    def test_from_current_source_keeps_single_dependency(self):
        with tempfile.TemporaryDirectory() as tmp:
            page_root = make_page_root(Path(tmp) / "page", 1)
            cur_src = copy_source(Path(tmp) / "cur" / "working-test" / "source",
                                  rules_body=REAL_RULES)
            for name, rel in FROM_SCENARIOS:
                with self.subTest(scenario=name):
                    module = load_scenario(name, rel)
                    result, out = run_source_page(module, page_root, str(cur_src))
                    html = self._html(result)
                    self.assertIn("ПРАВИЛА МАТЕРИАЛА: тег уже есть, правила перед Линией", out)
                    self.assertEqual(html.count(RULES_TAG), 1)
                    self.assertIsNone(helper.RULES_MARK.search(html))
                    self.assertNotIn(INLINE_RULES_MARK, html)
                    self.assertLess(html.index(RULES_TAG),
                                    html.index("function materialRulesAt"))
                    self.assertEqual(helper.verify(html, name), "правила перед Линией")

    def test_from_current_source_zero_tag_uses_copy_rules(self):
        marker = "/* правила из копии --from */\n"
        with tempfile.TemporaryDirectory() as tmp:
            page_root = make_page_root(Path(tmp) / "page", 0)
            cur_src = copy_source(Path(tmp) / "cur" / "working-test" / "source",
                                  rules_body=marker + REAL_RULES)
            for name, rel in FROM_SCENARIOS:
                with self.subTest(scenario=name):
                    module = load_scenario(name, rel)
                    result, out = run_source_page(module, page_root, str(cur_src))
                    html = self._html(result)
                    self.assertIn("ПРАВИЛА МАТЕРИАЛА: вставлены, правила перед Линией", out)
                    self.assertIn(marker, html)
                    self.assertNotIn(RULES_TAG, html)
                    self.assertEqual(len(helper.RULES_MARK.findall(html)), 1)
                    self.assertEqual(helper.verify(html, name), "правила перед Линией")

    def test_from_current_source_mismatch_rules_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            page_root = make_page_root(Path(tmp) / "page", 1)
            cur_src = copy_source(Path(tmp) / "cur" / "working-test" / "source",
                                  rules_body="/* другая версия */\n" + REAL_RULES)
            for name, rel in FROM_SCENARIOS:
                with self.subTest(scenario=name):
                    module = load_scenario(name, rel)
                    with self.assertRaises(SystemExit) as caught:
                        run_source_page(module, page_root, str(cur_src))
                    self.assertIn("смешала бы два дерева", str(caught.exception))

    def test_from_current_source_missing_rules_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            cur_src = copy_source(Path(tmp) / "cur" / "working-test" / "source")
            self.assertFalse((cur_src.parent / "tabel-v2" / "material-rules.js").exists())
            for tag_count in (1, 0):
                page_root = make_page_root(Path(tmp) / ("page-%d" % tag_count), tag_count)
                for name, rel in FROM_SCENARIOS:
                    with self.subTest(scenario=name, tags=tag_count):
                        module = load_scenario(name, rel)
                        with self.assertRaises(SystemExit) as caught:
                            run_source_page(module, page_root, str(cur_src))
                        self.assertIn("нет общих правил материала", str(caught.exception))

    def test_import_all_nine_by_path_clean_process(self):
        """Импорт каждого сценария по пути из чужого cwd — без подсказок.

        Проверка сделана в отдельном процессе: до импорта сценария помощник
        не загружен, PYTHONPATH снят, `sys.path` тестом не правится. Именно
        так сценарий загружает стенд или обёртка, и именно этот способ в
        раунде 1 был сломан у семи `tests/global`-сценариев.
        """
        helper_path = (HERE / "material_rules_page.py").resolve()
        template = textwrap.dedent("""
            import importlib.util, os, pathlib, sys
            assert 'material_rules_page' not in sys.modules, 'помощник уже импортирован'
            assert 'PYTHONPATH' not in os.environ, 'PYTHONPATH не снят'
            scenario = pathlib.Path(%r).resolve()
            spec = importlib.util.spec_from_file_location('qa41_import_only', scenario)
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            actual = pathlib.Path(mod.rules_page.__file__).resolve()
            expected = pathlib.Path(%r).resolve()
            assert actual == expected, (actual, expected)
            print('IMPORT_OK', actual)
        """)
        for name, rel in SCENARIOS:
            with self.subTest(scenario=name):
                code = template % (str(ROOT / rel), str(helper_path))
                env = os.environ.copy()
                env.pop("PYTHONPATH", None)
                for key in ("DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY"):
                    env.pop(key, None)
                with tempfile.TemporaryDirectory() as cwd:
                    run = subprocess.run([sys.executable, "-E", "-c", code], cwd=cwd,
                                         env=env, capture_output=True, text=True, timeout=120)
                self.assertEqual(run.returncode, 0,
                                 "%s: %s" % (name, run.stderr[-1500:]))
                self.assertIn("IMPORT_OK", run.stdout)
                self.assertIn(str(helper_path), run.stdout)

    def test_source_page_from_other_cwd_without_path_help(self):
        """`source_page` из чужого cwd после импорта по пути, без правок sys.path."""
        helper_path = (HERE / "material_rules_page.py").resolve()
        code = textwrap.dedent("""
            import importlib.util, pathlib, sys
            assert 'material_rules_page' not in sys.modules, 'помощник уже импортирован'
            scenario = pathlib.Path(%r).resolve()
            spec = importlib.util.spec_from_file_location('qa41_cwd_scn', scenario)
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            res = mod.source_page()
            html = res if isinstance(res, str) else res[0]
            assert mod.rules_page.verify(html, 'cwd') == 'правила перед Линией'
            print('CWD_OK', pathlib.Path(mod.rules_page.__file__).resolve())
        """) % str(ROOT / "tests" / "direction" / "material-modal-browser.py")
        with tempfile.TemporaryDirectory() as cwd:
            run = subprocess.run([sys.executable, "-E", "-c", code], cwd=cwd,
                                 capture_output=True, text=True, timeout=120)
        self.assertEqual(run.returncode, 0, run.stderr[-1500:])
        self.assertIn("CWD_OK", run.stdout)
        self.assertIn(str(helper_path), run.stdout)


if __name__ == "__main__":
    unittest.main(verbosity=2)
