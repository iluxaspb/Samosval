#!/usr/bin/env python3
"""Откат веб-содержимого не откатывает одобренный APK оболочки.

План аудита 106, п.8: номер оболочки (APK) и версия веб-содержимого — разные
вещи. Откат контента с 1287 на 1278 обязан оставить в version.json запись об
одобренном APK 1287: номер, полный URL и SHA-256 файла, который реально лежит
в apk/. Для этого рядом с файлами APK ведётся отдельный атомарный реестр
apk/apk-approved.json: он не лежит внутри releases/<build>/version.json и
потому переживает смену симлинка current.

Проверяются только временные каталоги и синтетические байты: сеть, настоящий
APK, стенд, устройство и публикация не нужны.

Запуск: python3 tests/android/apk-rollback.py
"""
import hashlib
import importlib.util
import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BASE = "https://samosval-test.iluxa.pro"
FAILS = []


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def check(title, condition, detail=""):
    if condition:
        print("  ок   %s" % title)
    else:
        FAILS.append(title if not detail else "%s: %s" % (title, detail))
        print("  ПЛОХО %s%s" % (title, "" if not detail else " — " + detail))


def sha(data):
    return hashlib.sha256(data).hexdigest()


def apk_record(code, data, version=None):
    return {
        "code": code,
        "url": "%s/apk/samosval-test-%d.apk" % (BASE, code),
        "sha256": sha(data),
        "version": version or "1.0.%d" % code,
        "file": "samosval-test-%d.apk" % code,
        "bytes": len(data),
    }


def make_root(tmp, version, build):
    """Синтетический корень репозитория: version.json, манифест и один ассет."""
    root = tmp / ("repo-" + build)
    (root / "working-test" / "build" / build).mkdir(parents=True, exist_ok=True)
    html = ("<html>%s</html>\n" % version).encode()
    app = ("app-%s\n" % build).encode()
    (root / "index-working-test.html").write_bytes(html)
    (root / "working-test" / "build" / build / "app.js").write_bytes(app)
    (root / "version.json").write_text(json.dumps({"version": version, "build": build}))
    (root / "working-test" / "build-manifest.json").write_text(json.dumps({
        "version": build,
        "assets": [
            {"url": "./index-working-test.html", "sha256": sha(html)},
            {"url": "./working-test/build/%s/app.js" % build, "sha256": sha(app)},
        ],
    }))
    return root


def make_release(dest, version, build, apk=None):
    rel = dest / "releases" / build
    rel.mkdir(parents=True, exist_ok=True)
    data = {"version": version, "build": build}
    if apk is not None:
        data["apk"] = apk
    (rel / "version.json").write_text(json.dumps(data))
    return rel


def put_apk(dest, record, data):
    apk_dir = dest / "apk"
    apk_dir.mkdir(parents=True, exist_ok=True)
    (apk_dir / record["file"]).write_bytes(data)


def write_registry(dest, record):
    apk_dir = dest / "apk"
    apk_dir.mkdir(parents=True, exist_ok=True)
    (apk_dir / "apk-approved.json").write_text(json.dumps(record))


def set_current(dest, build):
    current = dest / "current"
    if current.is_symlink() or current.exists():
        current.unlink()
    current.symlink_to(dest / "releases" / build)


def read_version(dest, build):
    return json.loads((dest / "releases" / build / "version.json").read_text())


def run_publish(pub, root, dest, dist, argv):
    """Вызвать публикатор как из командной строки, но на временных каталогах."""
    old_root, old_dest, old_dist = pub.ROOT, pub.DEST, pub.DIST_APK
    old_argv = sys.argv
    pub.ROOT, pub.DEST, pub.DIST_APK = root, dest, dist
    sys.argv = ["publish-test-app.py"] + list(argv)
    try:
        return pub.main()
    finally:
        pub.ROOT, pub.DEST, pub.DIST_APK = old_root, old_dest, old_dist
        sys.argv = old_argv


def expect_exit(fn):
    """Вернуть текст SystemExit или None, если отказ не произошёл."""
    try:
        fn()
    except SystemExit as exc:
        return str(exc)
    return None


def test_r1_content_rollback_keeps_approved_apk(tmp):
    """R1: current уже на 1278, реестр хранит 1287 — публикация 1278 не понижает."""
    data = b"shell-1287-bytes"
    rec = apk_record(1287, data, "1.0.1287")
    old_data = b"shell-1278-bytes"
    old = apk_record(1278, old_data, "1.0.1278")

    dest = tmp / "r1"
    make_release(dest, "1.17.87", "b1287", rec)
    put_apk(dest, rec, data)
    write_registry(dest, rec)
    make_release(dest, "1.17.78", "b1278", old)
    put_apk(dest, old, old_data)
    set_current(dest, "b1278")

    pub = load("publish_test_app_r1", ROOT / "tools" / "publish-test-app.py")
    run_publish(pub, make_root(tmp, "1.17.78", "b1278"), dest, tmp / "dist-r1", ["--no-apk"])
    published = read_version(dest, "b1278")
    apk = published.get("apk") or {}
    check("R1: откат контента сохраняет одобренный APK 1287", apk.get("code") == 1287,
          "запись %r" % (apk,))
    check("R1: URL одобренного APK — 1287", str(apk.get("url", "")).endswith(
        "/apk/samosval-test-1287.apk"), "URL %r" % apk.get("url"))
    check("R1: SHA-256 одобренного APK — от файла 1287", apk.get("sha256") == rec["sha256"],
          "SHA %r" % apk.get("sha256"))
    check("R1: версия контента осталась 1.17.78", published.get("version") == "1.17.78",
          "версия %r" % published.get("version"))


def test_r2_old_release_without_apk_field(tmp):
    """R2: откат на выпуск без поля apk не стирает одобренную запись 1287."""
    data = b"shell-1287-bytes"
    rec = apk_record(1287, data)
    dest = tmp / "r2"
    make_release(dest, "1.17.87", "b1287", rec)
    put_apk(dest, rec, data)
    write_registry(dest, rec)
    # Старый выпуск 1278 до появления поля apk.
    make_release(dest, "1.17.78", "b1278", None)
    set_current(dest, "b1278")

    pub = load("publish_test_app_r2", ROOT / "tools" / "publish-test-app.py")
    run_publish(pub, make_root(tmp, "1.17.78", "b1278"), dest, tmp / "dist-r2", ["--no-apk"])
    published = read_version(dest, "b1278")
    apk = published.get("apk") or {}
    check("R2: поле apk не исчезает на выпуске без apk", apk.get("code") == 1287,
          "запись %r" % (published,))


def test_r3_missing_file_stops_publication(tmp):
    """R3: запись 1287 без файла — отказ, а не URL на 404."""
    rec = apk_record(1287, b"shell-1287-bytes")
    dest = tmp / "r3"
    make_release(dest, "1.17.87", "b1287", rec)
    write_registry(dest, rec)
    set_current(dest, "b1287")

    pub = load("publish_test_app_r3", ROOT / "tools" / "publish-test-app.py")
    error = expect_exit(lambda: run_publish(
        pub, make_root(tmp, "1.17.78", "b1278"), dest, tmp / "dist-r3", ["--no-apk"]))
    check("R3: пропавший файл APK останавливает публикацию", error is not None,
          "публикация прошла молча")
    if error:
        check("R3: причина отказа называет файл 1287", "1287" in error or "samosval-test-1287.apk" in error,
              error)
    check("R3: новый выпуск не создан при отказе",
          not (dest / "releases" / "b1278" / "version.json").exists())


def test_r4_changed_bytes_stop_publication(tmp):
    """R4: файл на месте, но байты подменены — SHA не совпал, отказ."""
    rec = apk_record(1287, b"original-shell")
    dest = tmp / "r4"
    make_release(dest, "1.17.87", "b1287", rec)
    put_apk(dest, rec, b"tampered-shell")
    write_registry(dest, rec)
    set_current(dest, "b1287")

    pub = load("publish_test_app_r4", ROOT / "tools" / "publish-test-app.py")
    error = expect_exit(lambda: run_publish(
        pub, make_root(tmp, "1.17.78", "b1278"), dest, tmp / "dist-r4", ["--no-apk"]))
    check("R4: подмена байтов APK останавливает публикацию", error is not None,
          "публикация прошла молча")
    if error:
        check("R4: причина отказа — SHA-256", "SHA" in error or "sha" in error, error)


def test_r5_copies_are_verified(tmp):
    """R5: обе копии в apk/ сверяются по SHA после копирования."""
    old_data = b"shell-1278-bytes"
    old = apk_record(1278, old_data)
    new_data = b"shell-1287-bytes"
    new = apk_record(1287, new_data, "1.0.1287")
    dest = tmp / "r5"
    make_release(dest, "1.17.78", "b1278", old)
    put_apk(dest, old, old_data)
    write_registry(dest, old)
    set_current(dest, "b1278")

    dist = tmp / "dist-r5" / "apk"
    dist.mkdir(parents=True)
    (dist / "samosval-test-1287.apk").write_bytes(new_data)
    (dist / "apk-info.json").write_text(json.dumps({
        "code": 1287, "version": "1.0.1287", "file": "samosval-test-1287.apk",
        "sha256": new["sha256"], "bytes": len(new_data),
    }))
    root = make_root(tmp, "1.17.88", "b1288")

    pub = load("publish_test_app_r5", ROOT / "tools" / "publish-test-app.py")
    run_publish(pub, root, dest, dist, [])

    apk_dir = dest / "apk"
    named = apk_dir / "samosval-test-1287.apk"
    common = apk_dir / "samosval-test.apk"
    check("R5: файл с номером совпал по SHA с записью",
          named.is_file() and sha(named.read_bytes()) == new["sha256"])
    check("R5: общая копия samosval-test.apk совпала по SHA",
          common.is_file() and sha(common.read_bytes()) == new["sha256"])
    published = read_version(dest, "b1288").get("apk") or {}
    check("R5: version.json рекламирует тот же SHA", published.get("sha256") == new["sha256"])

    # Копирование, которое портит байты, обязано быть замечено проверкой.
    dest2 = tmp / "r5-corrupt"
    make_release(dest2, "1.17.78", "b1278", old)
    put_apk(dest2, old, old_data)
    write_registry(dest2, old)
    set_current(dest2, "b1278")
    real_copy2 = pub.shutil.copy2

    def corrupting_copy2(src, dst, *args, **kwargs):
        real_copy2(src, dst, *args, **kwargs)
        if "samosval-test" in str(dst):
            Path(dst).write_bytes(b"corrupted-copy")

    pub.shutil.copy2 = corrupting_copy2
    try:
        error = expect_exit(lambda: run_publish(pub, root, dest2, dist, []))
    finally:
        pub.shutil.copy2 = real_copy2
    check("R5: испорченная копия APK замечается, а не публикуется", error is not None,
          "испорченная копия принята")


def test_r6_same_code_different_file(tmp):
    """R6: тот же номер, другой файл — отказ, а не молчаливая потеря."""
    published = apk_record(1287, b"old-shell")
    dist = {"code": 1287, "version": "1.0.1287", "file": "samosval-test-1287.apk",
            "sha256": sha(b"new-shell"), "bytes": 9}
    pub = load("publish_test_app_r6", ROOT / "tools" / "publish-test-app.py")
    fn = getattr(pub, "decide_apk_file", None)
    error = expect_exit(lambda: (fn or pub.decide_apk)(published, dist, BASE))
    check("R6: номер не вырос, а файл другой — отказ", error is not None,
          "новый файл молча выброшен")
    if error:
        check("R6: отказ объясняет причину", "номер" in error and "другой" in error, error)


def test_r7_one_decision(tmp):
    """R7: запись и признак «публиковать файл» — одно решение."""
    pub = load("publish_test_app_r7", ROOT / "tools" / "publish-test-app.py")
    fn = getattr(pub, "decide_apk_file", None)
    check("R7: есть единая функция решения", fn is not None, "decide_apk_file отсутствует")
    if fn is None:
        return
    published = apk_record(1287, b"old")
    newer = {"code": 1288, "version": "1.0.1288", "file": "samosval-test-1288.apk",
             "sha256": sha(b"new"), "bytes": 3}
    same = dict(published, file="samosval-test-1287.apk", version="1.0.1287", bytes=3)
    older = {"code": 1270, "version": "1.0.1270", "file": "samosval-test-1270.apk",
             "sha256": sha(b"older"), "bytes": 5}

    record, publish_file = fn(published, newer, BASE)
    check("R7: новый APK — запись заменена и файл публикуется",
          record["code"] == 1288 and publish_file is True)
    record, publish_file = fn(published, same, BASE)
    check("R7: тот же APK — запись прежняя и файл не публикуется",
          record == published and publish_file is False)
    record, publish_file = fn(published, older, BASE)
    check("R7: старый APK — запись не понижается и файл не публикуется",
          record == published and publish_file is False)
    record, publish_file = fn(None, None, BASE)
    check("R7: без записи и без APK — пусто", record is None and publish_file is False)
    check("R7: decide_apk возвращает ту же запись",
          pub.decide_apk(published, newer, BASE) == fn(published, newer, BASE)[0])


def test_r8_rollback_switches_content_only(tmp):
    """R8: откат контента переключает current, но не трогает APK 1287."""
    data = b"shell-1287-bytes"
    rec = apk_record(1287, data)
    old_data = b"shell-1278-bytes"
    old = apk_record(1278, old_data)
    dest = tmp / "r8"
    make_release(dest, "1.17.87", "b1287", rec)
    put_apk(dest, rec, data)
    write_registry(dest, rec)
    make_release(dest, "1.17.78", "b1278", old)
    put_apk(dest, old, old_data)
    set_current(dest, "b1287")

    pub = load("publish_test_app_r8", ROOT / "tools" / "publish-test-app.py")
    fn = getattr(pub, "rollback_release", None)
    check("R8: есть переключение current на прошлый выпуск", fn is not None,
          "rollback_release отсутствует")
    if fn is None:
        return
    fn(dest, "b1278", BASE)
    check("R8: current переключён на 1278",
          (dest / "current").resolve() == (dest / "releases" / "b1278").resolve())
    published = read_version(dest, "b1278")
    check("R8: версия и build — откатываемого выпуска",
          published.get("version") == "1.17.78" and published.get("build") == "b1278")
    apk = published.get("apk") or {}
    check("R8: запись APK осталась 1287 с прежним SHA",
          apk.get("code") == 1287 and apk.get("sha256") == rec["sha256"])
    index = (dest / "apk" / "index.html").read_text()
    check("R8: страница установки не противоречит version.json",
          "1287" in index and rec["sha256"] in index)
    check("R8: файл 1287 остался на месте",
          (dest / "apk" / "samosval-test-1287.apk").is_file())


def test_r9_repeated_rollback_keeps_registry(tmp):
    """R9: 1278 → 1287 → 1278 не теряет реестр одобренного APK."""
    data = b"shell-1287-bytes"
    rec = apk_record(1287, data)
    old = apk_record(1278, b"shell-1278-bytes")
    dest = tmp / "r9"
    make_release(dest, "1.17.87", "b1287", rec)
    put_apk(dest, rec, data)
    write_registry(dest, rec)
    make_release(dest, "1.17.78", "b1278", old)
    put_apk(dest, old, b"shell-1278-bytes")
    set_current(dest, "b1287")

    pub = load("publish_test_app_r9", ROOT / "tools" / "publish-test-app.py")
    fn = getattr(pub, "rollback_release", None)
    check("R9: есть переключение current на прошлый выпуск", fn is not None,
          "rollback_release отсутствует")
    if fn is None:
        return
    for build in ("b1278", "b1287", "b1278"):
        fn(dest, build, BASE)
        apk = read_version(dest, build).get("apk") or {}
        check("R9: после отката на %s запись APK 1287 на месте" % build,
              apk.get("code") == 1287 and apk.get("sha256") == rec["sha256"])
    registry = json.loads((dest / "apk" / "apk-approved.json").read_text())
    check("R9: реестр не потерял 1287", registry.get("code") == 1287)


def test_repo_version_json_has_no_apk():
    data = json.loads((ROOT / "version.json").read_text())
    check("version.json в репозитории не содержит apk", "apk" not in data,
          "поле apk появляется только на сервере")


def main():
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        print("R1: откат контента и одобренный APK")
        test_r1_content_rollback_keeps_approved_apk(tmp)
        print("R2: выпуск без поля apk")
        test_r2_old_release_without_apk_field(tmp)
        print("R3: пропавший файл")
        test_r3_missing_file_stops_publication(tmp)
        print("R4: подмена байтов")
        test_r4_changed_bytes_stop_publication(tmp)
        print("R5: сверка копий")
        test_r5_copies_are_verified(tmp)
        print("R6: тот же номер, другой файл")
        test_r6_same_code_different_file(tmp)
        print("R7: одно решение")
        test_r7_one_decision(tmp)
        print("R8: откат контента")
        test_r8_rollback_switches_content_only(tmp)
        print("R9: повторный откат")
        test_r9_repeated_rollback_keeps_registry(tmp)
        print("защита репозитория")
        test_repo_version_json_has_no_apk()

    if FAILS:
        print("\nПРОВАЛЫ (%d):" % len(FAILS))
        for item in FAILS:
            print("  - " + item)
        return 1
    print("\nвсе проверки пройдены")
    return 0


if __name__ == "__main__":
    sys.exit(main())
