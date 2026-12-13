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


def published_apk(dest=None):
    """Запись об APK из уже опубликованного version.json (если она есть)."""
    dest = DEST if dest is None else Path(dest)
    path = dest / "current" / "version.json"
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    apk = data.get("apk")
    return apk if isinstance(apk, dict) and apk.get("code") else None


def apk_file_name(record) -> str:
    """Имя файла APK: из поля file, иначе из конца URL."""
    name = str((record or {}).get("file") or "").strip()
    if name:
        return name
    url = str((record or {}).get("url") or "").rstrip("/")
    return url.rsplit("/", 1)[-1] if url else ""


def read_approved(dest=None):
    """Отдельный реестр одобренного APK: переживает смену current.

    Раньше единственным носителем записи был current/version.json, поэтому
    откат содержимого на releases/1278 откатывал и номер, URL, SHA оболочки.
    Реестр лежит в apk/ рядом с файлами и от смены current не зависит.
    """
    dest = DEST if dest is None else Path(dest)
    path = dest / "apk" / "apk-approved.json"
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) and data.get("code") else None


def write_approved(dest, record) -> None:
    """Записать реестр атомарно: временный файл + os.replace."""
    dest = Path(dest)
    apk_dir = dest / "apk"
    apk_dir.mkdir(parents=True, exist_ok=True)
    payload = {
        "code": int(record["code"]),
        "url": str(record.get("url") or ""),
        "sha256": str(record.get("sha256") or ""),
        "version": str(record.get("version") or ""),
        "file": apk_file_name(record),
        "bytes": int(record.get("bytes") or 0),
    }
    target = apk_dir / "apk-approved.json"
    tmp = apk_dir / ".apk-approved.json.tmp"
    tmp.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
    os.replace(tmp, target)


def approved_record(current, registry, apk_dir, sha=sha256):
    """Самая новая запись об APK, файл которой реально лежит в apk/ и совпал по SHA.

    Берём максимум из current/version.json и отдельного реестра. Запись,
    которую нельзя подтвердить файлом, не откатывает публикацию на более
    старую: это значило бы рекламировать 404 или понизить оболочку.
    """
    apk_dir = Path(apk_dir)
    candidates = []
    problems = []
    for label, record in (("текущий выпуск", current), ("реестр", registry)):
        if not isinstance(record, dict):
            continue
        try:
            code = int(record.get("code") or 0)
        except (TypeError, ValueError):
            continue
        if code <= 0:
            continue
        name = apk_file_name(record)
        if not name:
            problems.append((code, f"{label}: нет имени файла APK"))
            continue
        path = apk_dir / name
        if not path.is_file():
            problems.append((code, f"{label}: нет файла {name}"))
            continue
        want = str(record.get("sha256") or "")
        if not want:
            problems.append((code, f"{label}: нет SHA-256 для {name}"))
            continue
        got = sha(path)
        if got != want:
            problems.append((code, f"{label}: SHA-256 {name} не совпал"))
            continue
        candidates.append({
            "code": code,
            "url": str(record.get("url") or ""),
            "sha256": want,
            "version": str(record.get("version") or ""),
            "file": name,
            "bytes": int(record.get("bytes") or path.stat().st_size),
        })
    best = max(candidates, key=lambda r: r["code"], default=None)
    best_code = best["code"] if best else 0
    # Неподтверждённая запись новее лучшей подтверждённой — это откат, а не успех.
    blocking = sorted((p for p in problems if p[0] > best_code), key=lambda p: p[0])
    if blocking:
        raise SystemExit(
            "одобренный APK не подтверждён: " + "; ".join(msg for _, msg in blocking)
            + ". Файл в apk/ обязан совпадать с записью по SHA-256.")
    return best


def decide_apk_file(published, dist_info, base=PUBLIC_BASE):
    """Одно решение: (запись в version.json, публиковать ли файл).

    Новый файл публикуется, только если он новее уже одобренного: выпуск
    содержимого не должен ни заново предлагать тот же APK, ни откатывать его.
    Тот же номер с другим файлом — ошибка: иначе новая оболочка молча терялась
    бы (номер — счётчик коммитов, а не отпечаток файла).
    """
    published = published or None
    newest = int((published or {}).get("code") or 0)
    code = int((dist_info or {}).get("code") or 0)
    if dist_info and code > newest:
        record = {
            "code": code,
            # Адрес — полный, с доменом: относительный («/apk/…») уже ломал
            # обновление (URL("/apk/…") падает с MalformedURLException).
            "url": f"{base.rstrip('/')}/apk/{dist_info['file']}",
            "sha256": dist_info["sha256"],
            "version": str(dist_info.get("version") or ""),
            "file": dist_info["file"],
            "bytes": int(dist_info.get("bytes") or 0),
        }
        return record, True
    if dist_info and code == newest and newest > 0:
        if str(dist_info.get("sha256") or "") != str((published or {}).get("sha256") or ""):
            raise SystemExit(
                f"номер оболочки не вырос ({code}), а файл другой: "
                f"{dist_info.get('sha256')} != {published.get('sha256')}. "
                "Пересоберите APK с новым номером или не публикуйте файл.")
    return published, False


def decide_apk(published, dist_info, base=PUBLIC_BASE):
    """Совместимая обёртка: только запись (для старых проверок и вызовов)."""
    record, _ = decide_apk_file(published, dist_info, base)
    return record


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


def switch_current(dest: Path, target: Path) -> None:
    """Атомарно переключить симлинк current на готовый выпуск."""
    current = dest / "current"
    tmp_link = dest / f".current.{target.name}.tmp"
    if tmp_link.is_symlink() or tmp_link.exists():
        tmp_link.unlink()
    tmp_link.symlink_to(target)
    os.replace(tmp_link, current)


def write_instruction(dest: Path, record) -> None:
    """Страница установки говорит ровно то же, что version.json."""
    if not record:
        return
    apk_dir = dest / "apk"
    apk_dir.mkdir(parents=True, exist_ok=True)
    (apk_dir / "index.html").write_text(
        INSTRUCTION.format(
            code=record["code"],
            version=record.get("version") or f"1.0.{record['code']}",
            sha=record["sha256"],
        ),
        encoding="utf-8",
    )


def rollback_release(dest, build, base=PUBLIC_BASE):
    """Переключить содержимое на существующий releases/<build>, сохранив APK.

    Откат веб-содержимого не должен откатывать оболочку: версия и build берутся
    из откатываемого выпуска, а поле apk — из отдельного реестра одобренного
    APK (с проверкой файла и SHA-256). Симлинк current переключается атомарно.

    Это ручная команда публикатора. Кнопка «Прошлые версии» в админке попрежнему
    откатывает только зеркало GitHub Pages (tools/rollback-release.mjs) и этот
    путь не вызывает — ограничение записано в docs/opyt-oshibok.md.
    """
    dest = Path(dest)
    release = dest / "releases" / build
    source = release / "version.json"
    if not source.is_file():
        raise SystemExit(f"нет выпуска {build}: {source} не найден")
    data = json.loads(source.read_text())
    approved = approved_record(published_apk(dest), read_approved(dest), dest / "apk")
    published = dict(data)
    published["version"] = data.get("version")
    published["build"] = data.get("build") or build
    if approved:
        published["apk"] = approved
        write_instruction(dest, approved)
        write_approved(dest, approved)
    else:
        # Подтверждённой записи нет: не рекламируем файл, которого может не быть.
        published.pop("apk", None)
        print("внимание: одобренная запись об APK не найдена, откат только содержимого",
              file=sys.stderr)
    tmp = release / ".version.json.tmp"
    tmp.write_text(json.dumps(published, ensure_ascii=False, separators=(",", ":")) + "\n")
    os.replace(tmp, source)
    switch_current(dest, release)
    print(json.dumps({"rolledBack": build, "current": str(dest / "current"),
                      "apk": approved["code"] if approved else None}, ensure_ascii=False))
    return build


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--no-apk", action="store_true")
    ap.add_argument("--rollback", metavar="BUILD",
                    help="переключить current на существующий выпуск, сохранив одобренный APK")
    args = ap.parse_args()

    if args.rollback:
        rollback_release(DEST, args.rollback, PUBLIC_BASE)
        return 0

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
    #
    # Одобренная запись берётся из двух источников: current/version.json и
    # отдельного реестра apk/apk-approved.json. Реестр переживает смену current,
    # поэтому откат содержимого на 1278 не откатывает оболочку 1287. Каждая
    # запись подтверждается фактическим файлом в apk/ и его SHA-256.
    apk_dir = DEST / "apk"
    keep = approved_record(published_apk(), read_approved(DEST), apk_dir)
    info = None
    apk_path = None
    if not args.no_apk:
        got = apk_info()
        if got:
            info, apk_path = got
    block, publish_file = decide_apk_file(keep, info, PUBLIC_BASE)
    published = dict(version)
    if block:
        published["apk"] = block
    (target / "version.json").write_text(
        json.dumps(published, ensure_ascii=False, separators=(",", ":")) + "\n"
    )

    # Копии APK и реестр пишутся до переключения current: страница и version.json
    # не могут рекламировать файл, которого нет или который не совпал по SHA-256.
    if block:
        apk_dir.mkdir(parents=True, exist_ok=True)
        named = apk_dir / apk_file_name(block)
        if publish_file:
            copy_verified(apk_path, named, block["sha256"])
        elif not named.is_file() or sha256(named) != block["sha256"]:
            raise SystemExit(
                f"нет подтверждённого файла APK {named}: запись оболочки "
                f"{block['code']} нечем подтвердить")
        copy_verified(named, apk_dir / "samosval-test.apk", block["sha256"])
        write_instruction(DEST, block)
        write_approved(DEST, block)

    # Атомарное переключение: временный симлинк + rename.
    switch_current(DEST, target)

    print(json.dumps({"published": str(target), "current": str(DEST / "current"),
                      "apk": block["code"] if block else None,
                      "apkNew": publish_file}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
