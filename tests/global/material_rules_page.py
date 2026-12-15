"""Аудит 106, №41: общие правила материала в страницах CI-сценариев.

Девять штатных сценариев (`tests/global/line-touch-targets`,
`line-caption-size`, `log-buttons`, `focus-return`, `paper-sticky-truck`,
`paper-scroll-hint`, `paper-viewer-zoom-restore`, `tests/direction/material-modal`
и `report-edit-material`) собирают страницу подменой `features/direction-ui.js`
из исходников в `index-working-test.html`. Сам тег общих правил
(`./working-test/tabel-v2/material-rules.js`) появляется в странице только
после штатной сборки, а собирать в этих прогонах нельзя. Поэтому помощник
ставит содержимое правил в страницу сам — перед модулем Линии:

* если тега ещё нет (текущая страница) — вставляет сам файл правил из того же
  дерева, откуда взят `direction-ui.js`, поэтому `--from` не смешивает два
  дерева: в старом исходнике без зависимости (`materialRulesAt` ещё нет)
  правила не нужны и страница не меняется, а новый исходник без файла правил —
  ошибка, а не тихая подстановка из ROOT;
* если тег уже есть (страница после штатной сборки) — оставляет как есть и
  только проверяет, что он стоит раньше модуля Линии.

`verify()` — обязательная проверка готового HTML до запуска браузера: без
зависимости новый `direction-ui.js` падает на первом же вызове
(`materialRulesAt`), поэтому страница без правил не должна доходить до прогона.
Помощник лежит в `tests/global/`, потому что этот каталог уже входит в фильтр
`paths` рабочего процесса приёмки: одиночная правка помощника запускает те же
девять сценариев. Из `tests/direction/` он загружается по пути через
`importlib`, как `tests/global/lobby-settings-browser.py` грузит свой стенд.
"""
import re
from pathlib import Path

RULES_DIR = "tabel-v2"
RULES_NAME = "material-rules.js"
RULES_TAG = '<script src="./working-test/tabel-v2/material-rules.js"></script>'
DIRECTION_TAG = re.compile(
    r'<script[^>]*src="\./working-test/build/[0-9a-f]+/direction-ui\.js"[^>]*></script>')
DIRECTION_MARK = "function materialRulesAt"


def rules_file(source_tree):
    """Файл правил из того же дерева, что и исходник direction-ui.

    `source_tree` — каталог вида `working-test/source`, откуда сценарий берёт
    `direction-ui.js` (ROOT или копия `--from`). Рядом с ним лежит
    `working-test/tabel-v2/material-rules.js`.
    """
    return Path(source_tree).parent / RULES_DIR / RULES_NAME


def _source_needs_rules(source_tree):
    """Нужна ли зависимость исходнику из этого дерева.

    Старые копии (RED-воспроизведения) держат `direction-ui.js` без
    `materialRulesAt` — им правила не нужны, и подменять их нельзя. Если файла
    исходника нет, считаем, что нужна: лучше явная ошибка, чем тихая страница
    без зависимости.
    """
    src = Path(source_tree) / "features" / "direction-ui.js"
    if not src.is_file():
        return True
    return "materialRulesAt" in src.read_text(encoding="utf-8")


def ensure(html, source_tree, page_root=None):
    """Вернуть страницу с гарантированной зависимостью правил.

    `source_tree` — каталог исходников (`.../working-test/source`), откуда взят
    `direction-ui.js`; `page_root` — каталог, чью страницу отдаёт сервер (ROOT).
    Возвращает `(html, mode)`: `mode` печатает сценарий в свой журнал.
    """
    tag = DIRECTION_TAG.search(html)
    if not tag:
        raise SystemExit("в index-working-test.html не найден тег модуля direction-ui")
    if RULES_TAG in html:
        if html.index(RULES_TAG) > tag.start():
            raise SystemExit("тег общих правил материала стоит после модуля Линии")
        if page_root is not None:
            served = Path(page_root) / "working-test" / RULES_DIR / RULES_NAME
            taken = rules_file(source_tree)
            if (served.resolve() != taken.resolve()
                    and served.read_bytes() != taken.read_bytes()):
                raise SystemExit(
                    "страница грузит правила из %s, а исходники взяты из %s — "
                    "проверка смешала бы два дерева" % (served, taken))
        return html, "тег уже есть"
    if not _source_needs_rules(source_tree):
        return html, "не нужны: исходник без общих правил"
    path = rules_file(source_tree)
    if not path.is_file():
        raise SystemExit("нет общих правил материала: %s (рядом с %s)"
                         % (path, source_tree))
    body = path.read_text(encoding="utf-8")
    if "</script" in body.lower():
        raise SystemExit("в таблице правил есть '</script' — inline-подмена невозможна")
    block = "<script>\n" + body + "\n</script>\n"
    return html[:tag.start()] + block + html[tag.start():], "вставлены"


def verify(html, where="source_page"):
    """Проверить готовый HTML: правила есть и стоят раньше модуля Линии.

    Срабатывает только на видимых признаках: подменённый новый исходник
    (`function materialRulesAt`) обязан иметь правила выше себя, тег сборки —
    стоять раньше модуля Линии. Старый исходник без зависимости признаков не
    оставляет и проверку проходит: ему правила не нужны (см. `ensure`).
    """
    inline_at = html.find(DIRECTION_MARK)
    if inline_at >= 0:
        rules_at = html.find("function normalizeMaterialName")
        if rules_at < 0 or rules_at > inline_at:
            raise SystemExit("в странице %s правила материала после модуля Линии"
                             % where)
        return "правила перед Линией"
    tag_at = html.find(RULES_TAG)
    module_at = html.find('/direction-ui.js"')
    if module_at < 0:
        raise SystemExit("в странице %s нет модуля Линии — проверять нечего" % where)
    if tag_at < 0:
        return "не требуются: исходник без общих правил"
    if tag_at > module_at:
        raise SystemExit("в странице %s тег правил материала после модуля Линии"
                         % where)
    return "тег перед Линией"
