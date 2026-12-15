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
* если тег уже есть (страница после штатной сборки) — оставляет один тег как
  есть и только проверяет, что он стоит раньше модуля Линии; старому
  самодостаточному исходнику (`--from` до выноса правил) чужой тег не нужен и
  убирается из возвращаемой страницы, иначе она тянула бы `material-rules.js`
  из другого дерева;
* повторный тег, тег вместе со встроенной копией и тег после модуля Линии —
  ошибка, а не тихая нормализация.

`verify()` — обязательная проверка готового HTML до запуска браузера: без
зависимости новый `direction-ui.js` падает на первом же вызове
(`materialRulesAt`), поэтому страница без правил не должна доходить до прогона.
Новый inline-модуль без правил отличается от старого самодостаточного по
`materialRulesAt`. Помощник лежит в `tests/global/`, потому что этот каталог уже
входит в фильтр `paths` рабочего процесса приёмки: одиночная правка помощника
запускает те же девять сценариев. Сценарии `tests/global` добавляют свой каталог
в `sys.path` до импорта, сценарии `tests/direction` — каталог `tests/global`:
так импорт по пути через `importlib` из чужого cwd работает без внешней
подготовки.
"""
import re
from pathlib import Path

RULES_DIR = "tabel-v2"
RULES_NAME = "material-rules.js"
RULES_TAG = '<script src="./working-test/tabel-v2/material-rules.js"></script>'
DIRECTION_TAG = re.compile(
    r'<script[^>]*src="\./working-test/build/[0-9a-f]+/direction-ui\.js"[^>]*></script>')
# Встроенный модуль Линии узнаётся по любой из его функций. Именно так, а не
# по `materialRulesAt`: в старой копии `direction-ui.js` этой функции ещё нет
# (общие правила тогда жили внутри неё), а страница с ней всё равно должна
# проверяться.
DIRECTION_MARK = re.compile(
    r'function (?:materialRulesAt|directionKey|directionLabel|directionTotals)\b')
# Встроенная копия файла правил. `normalizeMaterialName` для этого не годится:
# старая копия direction-ui.js тоже содержала функцию с таким именем, и
# проверка принимала её за правила. Хвост инициализации есть только в самом
# файле правил.
RULES_MARK = re.compile(r'root\.SamosvalMaterialRules\s*=\s*api')
# Признак нового inline-потребителя: он берёт правила из общего объекта и без
# них не работает. Старый самодостаточный `direction-ui.js` его не содержит.
NEW_CONSUMER_MARK = re.compile(r'\bmaterialRulesAt\b')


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
    tags = html.count(RULES_TAG)
    inline_rules = RULES_MARK.search(html)
    needs_rules = _source_needs_rules(source_tree)
    if tags > 1:
        raise SystemExit("тег общих правил материала повторяется в странице %d раза" % tags)
    if tags and inline_rules:
        raise SystemExit("копия правил материала задвоена: и тег, и встроенный текст")
    if tags:
        if html.index(RULES_TAG) > tag.start():
            raise SystemExit("тег общих правил материала стоит после модуля Линии")
        if not needs_rules:
            # Старый самодостаточный исходник из `--from`: страница могла быть
            # снята после сборки, но чужой тег `material-rules.js` ему не
            # нужен. Не оставляем ссылку на другое дерево — убираем тег.
            return html.replace(RULES_TAG, "", 1), "не нужны: исходник без общих правил"
        # Файл правил проверяется только у исходника, которому он нужен:
        # старым копиям без зависимости подменять нечего.
        if page_root is not None:
            served = Path(page_root) / "working-test" / RULES_DIR / RULES_NAME
            taken = rules_file(source_tree)
            if not taken.is_file():
                raise SystemExit("нет общих правил материала: %s (рядом с %s)"
                                 % (taken, source_tree))
            if not served.is_file():
                raise SystemExit("нет общих правил материала: %s (страница грузит его)"
                                 % served)
            if (served.resolve() != taken.resolve()
                    and served.read_bytes() != taken.read_bytes()):
                raise SystemExit(
                    "страница грузит правила из %s, а исходники взяты из %s — "
                    "проверка смешала бы два дерева" % (served, taken))
        return html, "тег уже есть"
    if inline_rules:
        if inline_rules.start() > tag.start():
            raise SystemExit("встроенная копия правил материала стоит после модуля Линии")
        return html, "вставлены"
    if not needs_rules:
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

    Проверка не зависит от того, чем закончилась сборка страницы:
      * внешний тег правил (страница после штатной сборки) и встроенная
        копия (вставка помощником) считаются равнозначно;
      * модуль Линии узнаётся и по тегу сборки, и по встроенному тексту;
      * старая копия исходника без зависимости признаков правил не оставляет
        и проверку проходит: ей правила не нужны (см. `ensure`).
    Повторный тег и одновременный тег со встроенной копией — ошибка: такая
    страница выполнит правила дважды.
    """
    tags = html.count(RULES_TAG)
    if tags > 1:
        raise SystemExit("в странице %s тег правил материала повторяется" % where)
    inline_rules = RULES_MARK.search(html)
    if tags and inline_rules:
        raise SystemExit("в странице %s копия правил материала задвоена: "
                         "и тег, и встроенный текст" % where)
    inline_mark = DIRECTION_MARK.search(html)
    module_at = DIRECTION_TAG.search(html)
    inline_at = inline_mark.start() if inline_mark else -1
    module_at = module_at.start() if module_at else -1
    anchor = inline_at if inline_at >= 0 else module_at
    if anchor < 0:
        raise SystemExit("в странице %s нет модуля Линии — проверять нечего" % where)
    if tags:
        if html.index(RULES_TAG) > anchor:
            raise SystemExit("в странице %s тег правил материала после модуля Линии"
                             % where)
        return "правила перед Линией" if inline_at >= 0 else "тег перед Линией"
    if inline_rules:
        if inline_rules.start() > anchor:
            raise SystemExit("в странице %s правила материала после модуля Линии"
                             % where)
        return "правила перед Линией"
    if NEW_CONSUMER_MARK.search(html):
        # Это новый inline-потребитель (`materialRulesAt`), а не старый
        # самодостаточный исходник: без общих правил он не заработает.
        raise SystemExit("в странице %s нет общих правил материала для нового "
                         "модуля Линии" % where)
    return "не требуются: исходник без общих правил"
