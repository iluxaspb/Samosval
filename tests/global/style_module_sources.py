"""Исходники CSS модуля style-04 для стендов (аудит 106, №43).

№43 вынес служебные участки стилей по владельцам:
`styles/owner-reset-hold.css` (удержание «Ходки») и
`styles/owner-settings-hub.css` (хаб настроек). Сборка склеивает их в прежнем
порядке: `styles/style-04.css`, затем файлы владельцев — это один модуль
`style-04` и один блок `<style>` в странице.

Стенд, который вставляет исходники в страницу, обязан взять весь модуль:
иначе правила владельцев (и проверки удержания и окон настроек) исчезнут
со страницы. Но состав зависит от дерева, из которого читает стенд:

* полный комплект — база и оба файла владельцев;
* прежняя монолитная база (до №43) — файлов владельцев нет, их блоки лежат
  внутри `style-04.css`; тогда берётся только база;
* неполный комплект — часть файлов владельцев есть, части нет: это ошибка
  копии, а не повод молча проверить половину правил.

Прежний стенд с `--from` подставлял недостающие файлы из текущих исходников.
Для style-04 это смешивало старую монолитную базу с новыми файлами владельцев
и давало правила дважды. Поэтому состав считается по фактическому дереву
(`files(root)`), а не по глобальной константе.

Помощник не ходит в сеть, не пишет файлы и не запускает сборку.
"""

from pathlib import Path

BASE = "styles/style-04.css"
OWNERS = ("styles/owner-reset-hold.css", "styles/owner-settings-hub.css")
# Названия участков — для проверки, что монолитная база действительно несёт
# вынесенные блоки, а не является новой базой без них.
OWNER_SECTIONS = ("Сброс таймера ходки", "Хаб настроек")


def plan(present, base_text=None):
    """Состав style-04 по фактам дерева.

    `present` — набор относительных путей, которые есть в дереве;
    `base_text` — текст базового файла (нужен, когда файлов владельцев нет,
    чтобы отличить прежнюю монолитную базу от новой без блоков).
    """
    present = set(present)
    if BASE not in present:
        raise SystemExit("нет исходника %s — модуль style-04 собрать нельзя" % BASE)
    missing = [rel for rel in OWNERS if rel not in present]
    if not missing:
        return (BASE,) + OWNERS
    if len(missing) < len(OWNERS):
        raise SystemExit(
            "неполный комплект файлов владельцев style-04: нет %s" % ", ".join(missing))
    # Файлов владельцев нет вовсе: это либо копия до №43 (монолитная база),
    # либо база новой версии без вынесенных блоков — второе потеряло бы
    # правила владельцев молча, поэтому проверяем содержимое.
    if base_text is not None:
        lost = [section for section in OWNER_SECTIONS if ("=== " + section) not in base_text]
        if lost:
            raise SystemExit(
                "в %s нет блоков владельцев и нет файлов владельцев: %s"
                % (BASE, ", ".join(lost)))
    return (BASE,)


def files(root):
    """Файлы модуля style-04 в дереве root: база и существующие владельцы."""
    root = Path(root)
    base = root / BASE
    present = {BASE} if base.is_file() else set()
    present.update(rel for rel in OWNERS if (root / rel).is_file())
    base_text = base.read_text(encoding="utf-8") if base.is_file() else None
    return plan(present, base_text)


def parts(root):
    """Пары (файл, байты) в порядке склейки модуля."""
    root = Path(root)
    return tuple((rel, (root / rel).read_bytes()) for rel in files(root))


def read_bytes(root):
    """Склейка модуля style-04 байтами, как её делает сборка."""
    return b"".join(raw for _, raw in parts(root))


def read_text(root):
    """Склейка модуля style-04 строкой UTF-8."""
    return read_bytes(root).decode("utf-8")
