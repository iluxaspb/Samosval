#!/usr/bin/env python3
"""Отпечаток оболочки APK: по нему решается, нужен ли новый APK-файл.

Содержимое приложения (сайт) обновляется по воздуху, а вшитая в APK копия
нужна только для самого первого запуска без интернета. Поэтому новый APK
собирается и раздаётся только тогда, когда меняется сама оболочка: код Kotlin,
манифест, ресурсы, иконки, настройки сборки.

Решение владельца 07.12.2026: правка музыки, экранов, отчётов и любого другого
содержимого нового APK не требует. Иначе телефон каждый раз показывал бы
«Обновление приложения», хотя оболочка та же.

Отпечаток — SHA-256 от отсортированных пар «путь + содержимое». Собранный
комплект `assets/www` и служебные каталоги Gradle в отпечаток не входят: они
не относятся к оболочке и меняются от каждой сборки.

Использование:
    python3 tools/apk-shell-fingerprint.py --print        # напечатать отпечаток
    python3 tools/apk-shell-fingerprint.py --needs-build  # 0 — APK нужен, 1 — нет
    python3 tools/apk-shell-fingerprint.py --write        # запомнить отпечаток
"""
import argparse
import hashlib
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SHELL = "android"
# Собранный комплект сайта: это содержимое, а не оболочка.
CONTENT = "assets/www"
# Каталоги, которые создаёт Gradle/IDE: от сборки к сборке меняются сами.
IGNORED_DIRS = {"build", ".gradle", ".idea"}
# Пояснения для людей не влияют на приложение.
IGNORED_SUFFIXES = {".md"}
IGNORED_NAMES = {".gitignore"}


def shell_files(root: Path = ROOT):
    """Пути файлов оболочки относительно каталога android/ (по возрастанию)."""
    base = Path(root) / SHELL
    found = []
    for path in sorted(base.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(base).as_posix()
        # Комплект лежит внутри android/app/src/main/assets/www — ищем его
        # на любом уровне, а не только в корне android/.
        if rel == CONTENT or rel.startswith(CONTENT + "/") or f"/{CONTENT}/" in f"/{rel}":
            continue
        parts = rel.split("/")[:-1]
        if any(part in IGNORED_DIRS for part in parts):
            continue
        if path.suffix.lower() in IGNORED_SUFFIXES:
            continue
        if path.name in IGNORED_NAMES:
            continue
        found.append(rel)
    return found


def fingerprint(root: Path = ROOT) -> str:
    digest = hashlib.sha256()
    base = Path(root) / SHELL
    for rel in shell_files(root):
        digest.update(rel.encode("utf-8"))
        digest.update(b"\0")
        digest.update((base / rel).read_bytes())
        digest.update(b"\0")
    return digest.hexdigest()


def state_path(root: Path = ROOT) -> Path:
    return Path(root) / "dist" / "apk" / "shell-fingerprint.txt"


def write_state(root: Path = ROOT) -> str:
    value = fingerprint(root)
    path = state_path(root)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(value + "\n")
    return value


def needs_build(root: Path = ROOT):
    """(нужен ли новый APK, причина). Безопасное направление — собрать."""
    path = state_path(root)
    if not path.is_file():
        return True, "нет отметки о прошлой сборке"
    if not (Path(root) / "dist" / "apk" / "apk-info.json").is_file():
        return True, "нет собранного APK"
    known = path.read_text().strip()
    current = fingerprint(root)
    if known != current:
        return True, "оболочка изменилась"
    return False, "оболочка не менялась"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    group = ap.add_mutually_exclusive_group(required=True)
    group.add_argument("--print", action="store_true", help="напечатать отпечаток")
    group.add_argument("--needs-build", action="store_true",
                       help="0 — новый APK нужен, 1 — не нужен")
    group.add_argument("--write", action="store_true", help="запомнить отпечаток")
    args = ap.parse_args()

    if args.print:
        print(fingerprint())
        return 0
    if args.write:
        print(write_state())
        return 0
    needed, reason = needs_build()
    print(reason)
    return 0 if needed else 1


if __name__ == "__main__":
    sys.exit(main())
