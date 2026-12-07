#!/usr/bin/env python3
"""Опубликовать сборку тестового приложения на свой сервер.

Раскладка на сервере:

    /srv/samosval-test-app/releases/<build>/   — полный комплект сайта
    /srv/samosval-test-app/current -> releases/<build>   (симлинк, переключается атомарно)
    /srv/samosval-test-app/apk/                — APK и страница-инструкция

Порядок:
  1) файлы копируются в releases/<build>/ и каждый сверяется по SHA-256;
  2) version.json получает поле `apk` (номер, адрес, SHA-256 файла) — по нему
     оболочка предлагает обновление самого APK;
  3) только после успешной сверки симлинк `current` переключается на новый выпуск;
  4) новый APK кладётся в apk/ вместе с короткой страницей-инструкцией.

Новый APK публикуется только если он новее уже опубликованного. Правка
содержимого (музыка, экраны, отчёты) нового APK не требует: в version.json
остаётся прежняя запись, и телефон не показывает «Обновление приложения».
Решение владельца 07.12.2026.

Старые выпуски не удаляются: это путь отката.

Использование:
    tools/publish-test-app.py                 # опубликовать текущую сборку
    tools/publish-test-app.py --no-apk        # не брать новый APK из dist
    tools/publish-test-app.py --dry-run       # показать, что будет сделано
"""
import argparse
import gzip
import hashlib
import json
import os
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
# Публичный адрес тестового канала: по нему оболочка качает APK.
PUBLIC_BASE = os.environ.get("SAMOSVAL_TEST_BASE", "https://samosval-test.iluxa.pro").rstrip("/")

DEST = Path(os.environ.get("SAMOSVAL_TEST_APP_DIR", "/srv/samosval-test-app"))
DIST_APK = ROOT / "dist" / "apk"


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def load_bundle():
    version = json.loads((ROOT / "version.json").read_text())
    manifest = json.loads((ROOT / "working-test" / "build-manifest.json").read_text())
    if manifest.get("version") != version.get("build"):
        raise SystemExit(
            f"манифест сборки {manifest.get('version')} не совпадает с version.json {version.get('build')}"
        )
    return version, manifest


def copy_verified(src: Path, dst: Path, want: str) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)
    got = sha256(dst)
    if got != want:
        raise SystemExit(f"файл {dst} не совпал по SHA-256: {got} != {want}")


# Расширения, которые сжимаем заранее. Caddy 2.6 сжимает на лету очень
# медленно (мелкими порциями, каждая ждёт подтверждения), из-за чего один
# файл на 1,2 МБ отдавался почти минуту. Готовый .gz отдаётся как обычный
# файл — быстро и всё равно в 3-4 раза меньше. Проверено 06.12.2026.
COMPRESS_EXT = {".js", ".mjs", ".css", ".html", ".json", ".webmanifest",
                ".svg", ".txt", ".md", ".map"}


def write_gzip(path: Path) -> None:
    if path.suffix.lower() not in COMPRESS_EXT:
        return
    data = path.read_bytes()
    # mtime=0 — файл воспроизводим: одинаковая сборка даёт одинаковый .gz.
    with gzip.GzipFile(filename="", mode="wb", fileobj=open(f"{path}.gz", "wb"),
                       compresslevel=6, mtime=0) as out:
        out.write(data)


def apk_info():
    path = DIST_APK / "apk-info.json"
    if not path.is_file():
        # Сборка без описания APK — незаконченный комплект, а не «APK не нужен».
        # Выпуск 1.17.101 (07.12.2026): в дерево выпуска скопировали сам .apk, но
        # не apk-info.json. Скрипт молча решил, что нового APK нет, опубликовал
        # содержимое и отчитался «выпуск готов», а телефон так и остался на
        # прежней оболочке. Намеренный отказ от APK выражается флагом --no-apk,
        # поэтому лежащий в dist/apk APK без описания — всегда ошибка.
        stray = sorted(p.name for p in DIST_APK.glob("*.apk")) if DIST_APK.is_dir() else []
        if stray:
            raise SystemExit(
                "в dist/apk лежит APK без apk-info.json: " + ", ".join(stray) +
                ". Комплект сборки неполный: новый APK не был бы опубликован. "
                "Пересоберите APK (tools/build-apk.sh) или используйте --no-apk.")
        return None
    info = json.loads(path.read_text())
    apk = DIST_APK / info["file"]
    if not apk.is_file():
        raise SystemExit(f"нет файла APK {apk}")
    got = sha256(apk)
    if got != info["sha256"]:
        raise SystemExit(f"APK не совпал по SHA-256: {got} != {info['sha256']}")
    return info, apk


def published_apk():
    """Запись об APK из уже опубликованного version.json (если она есть)."""
    path = DEST / "current" / "version.json"
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    apk = data.get("apk")
    return apk if isinstance(apk, dict) and apk.get("code") else None


def decide_apk(published, dist_info, base=PUBLIC_BASE):
    """Какая запись об APK попадёт в version.json.

    Новый файл публикуется, только если он новее уже опубликованного: выпуск
    содержимого (музыка, экраны, отчёты) не должен ни заново предлагать тот же
    APK, ни откатывать его на старую версию. Решение владельца 07.12.2026.
    """
    newest = int((published or {}).get("code") or 0)
    code = int((dist_info or {}).get("code") or 0)
    if dist_info and code > newest:
        return {
            "code": code,
            # Адрес — полный, с доменом: относительный («/apk/…») уже ломал
            # обновление (URL("/apk/…") падает с MalformedURLException).
            "url": f"{base.rstrip('/')}/apk/{dist_info['file']}",
            "sha256": dist_info["sha256"],
        }
    return published or None


INSTRUCTION = """<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Самосвал Тест — установка приложения</title>
<style>
  body{{margin:0;background:#0f172a;color:#e2e8f0;font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}}
  main{{max-width:640px;margin:0 auto;padding:24px}}
  h1{{font-size:22px;margin:8px 0 16px}}
  a.btn{{display:block;text-align:center;background:#b91c1c;color:#fff;text-decoration:none;padding:16px;border-radius:12px;font-weight:600;font-size:18px;margin:16px 0}}
  ol{{padding-left:22px}}
  li{{margin:8px 0}}
  .muted{{color:#94a3b8;font-size:14px}}
  code{{background:#1e293b;padding:2px 6px;border-radius:6px;font-size:14px}}
</style>
</head>
<body>
<main>
  <h1>Самосвал Тест — приложение для Android</h1>
  <a class="btn" href="./samosval-test.apk">Скачать и установить</a>
  <ol>
    <li>Нажмите кнопку выше — файл скачается на телефон.</li>
    <li>Откройте загруженный файл. Если телефон спросит про источник — разрешите установку из этого источника.</li>
    <li>Нажмите «Установить» и откройте приложение.</li>
    <li>Войдите своей почтой и паролем, как на сайте.</li>
  </ol>
  <p class="muted">Приложение работает без интернета: копия сохранена на телефоне.
  Содержимое обновляется само. Если приложение уже установлено, скачивать файл заново
  не нужно — оно предложит обновление само.</p>
  <p class="muted">Версия оболочки {code} · {version} · SHA-256 <code>{sha}</code></p>
  <p class="muted">Веб-версия остаётся доступной:
  <a href="../index-working-test.html" style="color:#93c5fd">открыть в браузере</a>.</p>
</main>
</body>
</html>
"""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--no-apk", action="store_true")
    args = ap.parse_args()

    version, manifest = load_bundle()
    build = version["build"]
    assets = manifest["assets"]
    target = DEST / "releases" / build

    print(json.dumps({"build": build, "version": version.get("version"), "assets": len(assets),
                      "target": str(target)}, ensure_ascii=False))
    if args.dry_run:
        return 0

    missing = [a["url"] for a in assets if not (ROOT / a["url"].removeprefix("./")).is_file()]
    if missing:
        print("НЕТ ФАЙЛОВ:", *missing[:10], sep="\n  ", file=sys.stderr)
        return 1

    target.mkdir(parents=True, exist_ok=True)
    for asset in assets:
        rel = asset["url"].removeprefix("./")
        copy_verified(ROOT / rel, target / rel, asset["sha256"])
        write_gzip(target / rel)

    # Служебные файлы канала, которые не входят в манифест: service worker
    # (его нельзя кэшировать) и страницы восстановления, на которые ссылается
    # приложение. Без них страница открывается, но офлайн и восстановление
    # обновления не работают — это ловушка, на которую уже наступали.
    # build-manifest.json — список файлов с SHA-256: по нему оболочка APK
    # скачивает и проверяет обновления. Он тоже не входит в RECORDS.
    extra = ["sw-working-test.js", "working-test/build-manifest.json",
             "update-working-test.html", "queue-doctor.html",
             "auth-check.html", "recovery-3.4.html"]
    for name in extra:
        src = ROOT / name
        if src.is_file():
            shutil.copy2(src, target / name)
            write_gzip(target / name)
        else:
            print(f"внимание: нет служебного файла {name}", file=sys.stderr)

    # version.json — единственный файл, который меняется на сервере: в него
    # добавляются сведения об APK. В манифест он не входит, SHA не ломается.
    #
    # Новый APK нужен только когда меняется оболочка (код, манифест, ресурсы).
    # Правка содержимого — музыка, экраны, отчёты — приходит вместе со сборкой
    # сайта, и тогда в version.json остаётся прежняя запись об APK: телефон не
    # показывает «Обновление приложения» без причины (решение владельца
    # 07.12.2026). Старая запись также не даёт откатить APK на прежнюю версию.
    keep = published_apk()
    info = None
    apk_path = None
    if not args.no_apk:
        got = apk_info()
        if got:
            info, apk_path = got
    use_new_apk = info is not None and int(info["code"]) > int((keep or {}).get("code") or 0)
    block = decide_apk(keep, info)
    published = dict(version)
    if block:
        published["apk"] = block
    (target / "version.json").write_text(
        json.dumps(published, ensure_ascii=False, separators=(",", ":")) + "\n"
    )

    # Атомарное переключение: временный симлинк + rename.
    current = DEST / "current"
    tmp_link = DEST / f".current.{build}.tmp"
    if tmp_link.is_symlink() or tmp_link.exists():
        tmp_link.unlink()
    tmp_link.symlink_to(target)
    os.replace(tmp_link, current)

    if use_new_apk:
        apk_dir = DEST / "apk"
        apk_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(apk_path, apk_dir / info["file"])
        shutil.copy2(apk_path, apk_dir / "samosval-test.apk")
        (apk_dir / "index.html").write_text(
            INSTRUCTION.format(code=info["code"], version=info["version"], sha=info["sha256"]),
            encoding="utf-8",
        )

    print(json.dumps({"published": str(target), "current": str(current),
                      "apk": block["code"] if block else None,
                      "apkNew": use_new_apk}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
