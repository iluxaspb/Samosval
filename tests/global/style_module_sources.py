"""Исходники CSS модуля style-04 для стендов (аудит 106, №43).

№43 вынес служебные участки стилей по владельцам:
`styles/owner-reset-hold.css` (удержание «Ходки») и
`styles/owner-settings-hub.css` (хаб настроек). Сборка склеивает их в прежнем
порядке: `styles/style-04.css`, затем файлы владельцев — это один модуль
`style-04` и один блок `<style>` в странице.

Стенд, который вставляет исходники в страницу, обязан взять весь модуль:
иначе правила владельцев (и проверки удержания и окон настроек) исчезнут
со страницы. В копии исходников до №43 файлов владельцев нет — те же правила
лежат внутри одного `style-04.css`, поэтому тогда берётся один файл.

Помощник не ходит в сеть, не пишет файлы и не запускает сборку.
"""

from pathlib import Path

BASE = "styles/style-04.css"
OWNERS = ("styles/owner-reset-hold.css", "styles/owner-settings-hub.css")


def files(root):
    """Файлы модуля style-04 в дереве root: база и существующие владельцы."""
    root = Path(root)
    if not (root / BASE).is_file():
        raise SystemExit("нет исходника %s в %s" % (BASE, root))
    out = [BASE]
    for rel in OWNERS:
        if (root / rel).is_file():
            out.append(rel)
    return tuple(out)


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
