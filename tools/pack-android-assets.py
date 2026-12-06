#!/usr/bin/env python3
"""Собрать комплект приложения для Android-оболочки (assets/www).

Берём ровно те файлы, которые перечислены в RECORDS сервис-воркера, — это и
есть полный комплект сайта. Плюс version.json (он не в RECORDS, потому что SW
его не кэширует).

Один источник кода, один список файлов: если сборка добавила новый модуль, он
попадёт и на сайт, и в APK автоматически.

Использование:
    python3 tools/pack-android-assets.py            # собрать
    python3 tools/pack-android-assets.py --check    # только проверить
"""
import argparse
import json
import re
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SW = ROOT / "sw-working-test.js"
OUT = ROOT / "android" / "app" / "src" / "main" / "assets" / "www"


def records():
    text = SW.read_text()
    m = re.search(r"^const RECORDS = (\[.*?\]);$", text, re.M | re.S)
    if not m:
        raise SystemExit("не нашёл RECORDS в sw-working-test.js")
    return json.loads(m.group(1))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()

    recs = records()
    version = json.loads((ROOT / "version.json").read_text())
    files = [r["url"].removeprefix("./") for r in recs] + ["version.json"]

    missing = [f for f in files if not (ROOT / f).is_file()]
    if missing:
        print("НЕТ ФАЙЛОВ:", *missing[:10], sep="\n  ")
        return 1

    if args.check:
        have = set()
        if OUT.is_dir():
            have = {str(p.relative_to(OUT)).replace("\\", "/") for p in OUT.rglob("*") if p.is_file()}
        need = set(files)
        print(json.dumps({
            "build": version["build"],
            "version": version["version"],
            "files": len(need),
            "in_assets": len(have),
            "missing_in_assets": sorted(need - have)[:10],
            "extra_in_assets": sorted(have - need)[:10],
        }, ensure_ascii=False, indent=2))
        return 0 if need == have else 2

    if OUT.exists():
        shutil.rmtree(OUT)
    for rel in files:
        src = ROOT / rel
        dst = OUT / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)

    total = sum((OUT / f).stat().st_size for f in files)
    print(json.dumps({
        "build": version["build"],
        "version": version["version"],
        "files": len(files),
        "bytes": total,
        "mb": round(total / 1048576, 2),
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
