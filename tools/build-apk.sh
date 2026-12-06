#!/usr/bin/env bash
# Собрать APK-оболочку тестового приложения.
#
# Один источник кода: сначала собирается (или берётся готовая) сборка сайта,
# затем её файлы кладутся в assets/www, затем собирается APK и подписывается
# ключом из /home/iluxa/samosval-secrets/android.
#
# Использование:
#   tools/build-apk.sh              # собрать и положить в dist/apk
#   tools/build-apk.sh --no-pack    # не пересобирать assets/www
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ANDROID="$ROOT/android"
SECRETS="${SAMOSVAL_ANDROID_SECRETS:-/home/iluxa/samosval-secrets/android}"
KEYPROPS="$SECRETS/keystore.properties"
DIST="$ROOT/dist/apk"

export JAVA_HOME="${JAVA_HOME:-/usr/lib/jvm/java-21-openjdk-amd64}"
export ANDROID_HOME="${ANDROID_HOME:-/home/iluxa/android-sdk}"
export ANDROID_SDK_ROOT="$ANDROID_HOME"

PACK=1
FORCE=0
for arg in "$@"; do
  case "$arg" in
    --no-pack) PACK=0 ;;
    --force) FORCE=1 ;;
    *) echo "неизвестный аргумент: $arg" >&2; exit 2 ;;
  esac
done

if [ ! -f "$KEYPROPS" ]; then
  echo "НЕТ КЛЮЧА ПОДПИСИ: $KEYPROPS" >&2
  echo "Ключ не восстанавливается. Потеря = установленный APK больше не обновить." >&2
  exit 1
fi

# shellcheck disable=SC1090
set -a; . "$KEYPROPS"; set +a

# Новый APK нужен только когда меняется сама оболочка (код Kotlin, манифест,
# ресурсы, настройки сборки). Правка содержимого — музыка, экраны, отчёты —
# приходит вместе со сборкой сайта по воздуху. Без этой проверки каждый выпуск
# давал новый номер APK, и телефон показывал «Обновление приложения» без
# причины (решение владельца 07.12.2026).
if [ "$FORCE" = 0 ]; then
  if REASON="$(python3 "$ROOT/tools/apk-shell-fingerprint.py" --needs-build)"; then
    echo "новый APK нужен: $REASON"
  else
    echo "APK не пересобираю: $REASON"
    echo "Содержимое обновится само по воздуху; APK нужен только при правке оболочки."
    echo "Собрать принудительно: tools/build-apk.sh --force"
    exit 0
  fi
fi

if [ "$PACK" = 1 ]; then
  python3 "$ROOT/tools/pack-android-assets.py"
else
  python3 "$ROOT/tools/pack-android-assets.py" --check
fi

CODE="$(git -C "$ROOT" rev-list --count HEAD)"
NAME="1.0.$CODE"

cd "$ANDROID"
./gradlew assembleDirectRelease --no-daemon -q \
  -PVERSION_CODE="$CODE" \
  -PVERSION_NAME="$NAME" \
  -PSAMOSVAL_KEYSTORE="$SAMOSVAL_KEYSTORE" \
  -PSAMOSVAL_KEYSTORE_PASSWORD="$SAMOSVAL_KEYSTORE_PASSWORD" \
  -PSAMOSVAL_KEY_ALIAS="$SAMOSVAL_KEY_ALIAS" \
  -PSAMOSVAL_KEY_PASSWORD="$SAMOSVAL_KEY_PASSWORD"

APK="$ANDROID/app/build/outputs/apk/direct/release/app-direct-release.apk"
if [ ! -f "$APK" ]; then
  echo "сборка не дала APK: $APK" >&2
  exit 1
fi

# Подпись обязана быть нашим ключом, а не отладочным.
CERT="$("$ANDROID_HOME/build-tools/34.0.0/apksigner" verify --print-certs "$APK" \
  | sed -n 's/^Signer #1 certificate DN: //p' | head -1)"
case "$CERT" in
  *"CN=Samosval Test"*) ;;
  *) echo "APK подписан НЕ нашим ключом: $CERT" >&2; exit 1 ;;
esac

mkdir -p "$DIST"
cp "$APK" "$DIST/samosval-test-$CODE.apk"
cp "$APK" "$DIST/samosval-test.apk"
SHA="$(sha256sum "$DIST/samosval-test-$CODE.apk" | cut -d' ' -f1)"
SIZE="$(stat -c%s "$DIST/samosval-test-$CODE.apk")"

python3 - "$DIST/apk-info.json" "$CODE" "$NAME" "$SHA" "$SIZE" <<'PY'
import json, sys, pathlib
out, code, name, sha, size = sys.argv[1:6]
pathlib.Path(out).write_text(json.dumps({
    "code": int(code), "version": name, "sha256": sha, "bytes": int(size),
    "file": f"samosval-test-{code}.apk",
}, ensure_ascii=False, indent=2) + "\n")
PY

echo "APK: $DIST/samosval-test-$CODE.apk"
echo "versionCode=$CODE versionName=$NAME"
echo "sha256=$SHA"

# Запомнить отпечаток оболочки: следующий выпуск без правки оболочки новый APK
# не потребует.
python3 "$ROOT/tools/apk-shell-fingerprint.py" --write >/dev/null
echo "отпечаток оболочки записан"
