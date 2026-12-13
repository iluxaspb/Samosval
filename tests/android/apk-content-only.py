#!/usr/bin/env python3
"""Новый APK выпускается только тогда, когда меняется сама оболочка.

Решение владельца 07.12.2026: музыка, экраны, отчёты и прочее содержимое
приходят вместе со сборкой сайта. Пересобирать и раздавать из-за них APK не
нужно: иначе телефон каждый раз показывает «Обновление приложения», хотя
оболочка та же, а обновлять файл вручную приходится без причины.

Проверяем два правила:
  1) отпечаток оболочки меняется от правки кода, манифеста и ресурсов, но не
     меняется от правки собранного комплекта `assets/www` — это содержимое;
  2) публикация без нового APK оставляет в `version.json` прежнюю запись об
     APK, а новый файл заменяет её только если он действительно новее.

Запуск: python3 tests/android/apk-content-only.py
"""
import importlib.util
import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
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


def make_shell(root):
    """Минимальный скелет оболочки: код, манифест, ресурсы и собранный комплект."""
    files = {
        "android/app/src/main/java/pro/iluxa/samosvaltest/MainActivity.kt": "class MainActivity\n",
        "android/app/src/main/AndroidManifest.xml": "<manifest/>\n",
        "android/app/src/main/res/values/strings.xml": "<resources/>\n",
        "android/app/build.gradle.kts": "android { }\n",
        "android/app/src/main/assets/www/index-working-test.html": "<html>старое содержимое</html>\n",
        "android/app/src/main/assets/www/working-test/build/old/app.js": "old()\n",
    }
    for name, text in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)


def test_fingerprint_ignores_content(root):
    fp = load("apk_shell_fingerprint", ROOT / "tools" / "apk-shell-fingerprint.py")
    before = fp.fingerprint(root)

    # Содержимое (собранный комплект) к оболочке не относится.
    (root / "android/app/src/main/assets/www/index-working-test.html").write_text(
        "<html>новое содержимое</html>\n")
    (root / "android/app/src/main/assets/www/working-test/build/new/app.js").parent.mkdir(
        parents=True, exist_ok=True)
    (root / "android/app/src/main/assets/www/working-test/build/new/app.js").write_text("new()\n")
    check("правка содержимого не меняет отпечаток оболочки", fp.fingerprint(root) == before)

    # Пояснения для людей тоже к оболочке не относятся.
    (root / "android/README.md").write_text("# Как собрать\n")
    check("правка README не меняет отпечаток", fp.fingerprint(root) == before)

    # Код оболочки — меняет.
    (root / "android/app/src/main/java/pro/iluxa/samosvaltest/MainActivity.kt").write_text(
        "class MainActivity { fun updated() = 1 }\n")
    check("правка кода оболочки меняет отпечаток", fp.fingerprint(root) != before)


def test_fingerprint_sees_shell_parts(root):
    fp = load("apk_shell_fingerprint", ROOT / "tools" / "apk-shell-fingerprint.py")
    base = fp.fingerprint(root)

    manifest = root / "android/app/src/main/AndroidManifest.xml"
    manifest.write_text("<manifest android:versionCode=\"2\"/>\n")
    changed_manifest = fp.fingerprint(root)
    check("правка манифеста меняет отпечаток", changed_manifest != base)

    strings = root / "android/app/src/main/res/values/strings.xml"
    strings.write_text("<resources><string name=\"app_name\">Самосвал</string></resources>\n")
    check("правка ресурсов меняет отпечаток", fp.fingerprint(root) != changed_manifest)

    (root / "android/app/src/main/java/pro/iluxa/samosvaltest/New.kt").write_text("class New\n")
    check("новый файл оболочки меняет отпечаток", fp.fingerprint(root) != base)


def test_needs_build(root):
    fp = load("apk_shell_fingerprint", ROOT / "tools" / "apk-shell-fingerprint.py")
    # Отметки о прошлой сборке и файла APK нет — сборка нужна.
    check("без отметки о сборке APK нужен", fp.needs_build(root)[0] is True)

    dist = root / "dist" / "apk"
    dist.mkdir(parents=True, exist_ok=True)
    (dist / "apk-info.json").write_text(json.dumps({"code": 1, "file": "samosval-test-1.apk"}))
    fp.write_state(root)
    check("после отметки и сборки APK не нужен", fp.needs_build(root)[0] is False)

    (root / "android/app/src/main/java/pro/iluxa/samosvaltest/MainActivity.kt").write_text(
        "class MainActivity { val changed = true }\n")
    check("после правки оболочки APK снова нужен", fp.needs_build(root)[0] is True)

    # Отметка есть, но файла APK нет — собрать заново.
    fp.write_state(root)
    (dist / "apk-info.json").unlink()
    check("без файла APK сборка нужна", fp.needs_build(root)[0] is True)


def test_publish_decision(root):
    pub = load("publish_test_app", ROOT / "tools" / "publish-test-app.py")
    base = "https://samosval-test.iluxa.pro"
    published = {"code": 1263, "url": base + "/apk/samosval-test-1263.apk", "sha256": "aa"}

    def core(record):
        """Только то, по чему оболочка решает обновляться."""
        return {k: record.get(k) for k in ("code", "url", "sha256")}

    # Содержимое обновили, новый APK не собирали — прежняя запись остаётся.
    check("без нового APK прежняя запись остаётся",
          pub.decide_apk(published, None, base) == published)

    newer = {"code": 1264, "version": "1.0.1264", "file": "samosval-test-1264.apk",
             "sha256": "bb", "bytes": 1}
    # Пункт 8: запись несёт ещё version/file/bytes — по ним берётся подпись
    # версии и проверяется, что файл лежит в apk/ и совпал по SHA-256.
    record = pub.decide_apk(published, newer, base)
    check("новый APK заменяет запись",
          core(record) == {
              "code": 1264, "url": base + "/apk/samosval-test-1264.apk", "sha256": "bb"})
    check("запись несёт подпись версии и имя файла",
          record.get("version") == "1.0.1264"
          and record.get("file") == "samosval-test-1264.apk")

    older = {"code": 1260, "version": "1.0.1260", "file": "samosval-test-1260.apk",
             "sha256": "cc", "bytes": 1}
    check("старый APK не откатывает запись",
          pub.decide_apk(published, older, base) == published)

    check("без прежней записи и без APK поля нет", pub.decide_apk(None, None, base) is None)
    check("без прежней записи новый APK публикуется",
          core(pub.decide_apk(None, newer, base)) == {
              "code": 1264, "url": base + "/apk/samosval-test-1264.apk", "sha256": "bb"})

    # Выпуск 1.17.101: в dist/apk оказался сам .apk без apk-info.json. Скрипт
    # молча решил, что нового APK нет, и опубликовал только содержимое, хотя
    # отчитался «выпуск готов». Такое дерево — незаконченный комплект.
    dist = root / "dist" / "apk"
    dist.mkdir(parents=True, exist_ok=True)
    (dist / "samosval-test-1273.apk").write_bytes(b"apk")
    pub.DIST_APK = dist
    try:
        pub.apk_info()
    except SystemExit as exc:
        check("APK без описания останавливает публикацию",
              "apk-info.json" in str(exc) and "samosval-test-1273.apk" in str(exc))
    else:
        check("APK без описания останавливает публикацию", False)

    # Намеренный отказ от APK выражается флагом --no-apk: без файлов apk_info молчит.
    (dist / "samosval-test-1273.apk").unlink()
    check("пустой dist/apk не мешает публикации содержимого", pub.apk_info() is None)


def main():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        make_shell(root)

        print("отпечаток оболочки")
        test_fingerprint_ignores_content(root)

        print("части оболочки")
        test_fingerprint_sees_shell_parts(root)

        print("нужна ли сборка")
        test_needs_build(root)

        print("решение публикации")
        test_publish_decision(root)

    if FAILS:
        print("\nПРОВАЛЫ (%d):" % len(FAILS))
        for item in FAILS:
            print("  - " + item)
        return 1
    print("\nвсе проверки пройдены")
    return 0


if __name__ == "__main__":
    sys.exit(main())
