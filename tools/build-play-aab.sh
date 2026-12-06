#!/usr/bin/env bash
# Собрать Android App Bundle (AAB) для закрытого тестового трека Google Play.
#
# Отличие от tools/build-apk.sh:
#   - собирается flavor "play": applicationId pro.iluxa.samosval, без права
#     REQUEST_INSTALL_PACKAGES и без самообновления (правило Play
#     «Device and network abuse»); обновления такой сборки приносит только Play;
#   - на выходе .aab, а не .apk: Google Play с 2021 года принимает только AAB;
#   - подпись — тот же ключ из /home/iluxa/samosval-secrets/android, но здесь он
#     играет роль upload key: подпись приложения для магазина делает Google
#     (Play App Signing).
#
# Использование:
#   tools/build-play-aab.sh            # собрать AAB и положить в dist/play
#   tools/build-play-aab.sh --no-pack  # не пересобирать assets/www
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ANDROID="$ROOT/android"
SECRETS="${SAMOSVAL_ANDROID_SECRETS:-/home/iluxa/samosval-secrets/android}"
KEYPROPS="$SECRETS/keystore.properties"
DIST="$ROOT/dist/play"

export JAVA_HOME="${JAVA_HOME:-/usr/lib/jvm/java-21-openjdk-amd64}"
export ANDROID_HOME="${ANDROID_HOME:-/home/iluxa/android-sdk}"
export ANDROID_SDK_ROOT="$ANDROID_HOME"

PACK=1
for arg in "$@"; do
  case "$arg" in
    --no-pack) PACK=0 ;;
    *) echo "неизвестный аргумент: $arg" >&2; exit 2 ;;
  esac
done

if [ ! -f "$KEYPROPS" ]; then
  echo "НЕТ КЛЮЧА ПОДПИСИ: $KEYPROPS" >&2
  echo "Ключ не восстанавливается. Потеря = сборку Play больше не обновить." >&2
  exit 1
fi

# shellcheck disable=SC1090
set -a; . "$KEYPROPS"; set +a

if [ "$PACK" = 1 ]; then
  python3 "$ROOT/tools/pack-android-assets.py"
else
  python3 "$ROOT/tools/pack-android-assets.py" --check
fi

CODE="$(git -C "$ROOT" rev-list --count HEAD)"
NAME="1.0.$CODE"

cd "$ANDROID"
./gradlew bundlePlayRelease --no-daemon -q \
  -PVERSION_CODE="$CODE" \
  -PVERSION_NAME="$NAME" \
  -PSAMOSVAL_KEYSTORE="$SAMOSVAL_KEYSTORE" \
  -PSAMOSVAL_KEYSTORE_PASSWORD="$SAMOSVAL_KEYSTORE_PASSWORD" \
  -PSAMOSVAL_KEY_ALIAS="$SAMOSVAL_KEY_ALIAS" \
  -PSAMOSVAL_KEY_PASSWORD="$SAMOSVAL_KEY_PASSWORD"

AAB="$ANDROID/app/build/outputs/bundle/playRelease/app-play-release.aab"
if [ ! -f "$AAB" ]; then
  echo "сборка не дала AAB: $AAB" >&2
  exit 1
fi

# Подпись обязана быть нашей: проверяем jarsigner'ом (apksigner AAB не читает).
# -strict для AAB не годится: он ругается на структуру bundle, а не на подпись.
if ! "$JAVA_HOME/bin/jarsigner" -verify "$AAB" > /tmp/opencode/play-aab-verify.txt 2>&1; then
  echo "AAB не прошёл проверку подписи:" >&2
  cat /tmp/opencode/play-aab-verify.txt >&2
  exit 1
fi
if ! grep -q "jar verified" /tmp/opencode/play-aab-verify.txt; then
  echo "AAB не подписан:" >&2
  cat /tmp/opencode/play-aab-verify.txt >&2
  exit 1
fi
CERT="$("$JAVA_HOME/bin/keytool" -printcert -jarfile "$AAB" 2>/dev/null \
  | sed -n 's/^Owner: //p' | head -1)"
case "$CERT" in
  *"CN=Samosval Test"*) ;;
  *) echo "AAB подписан НЕ нашим ключом: ${CERT:-неизвестно}" >&2; exit 1 ;;
esac

# Правило Play: в сборке магазина не должно быть права на установку APK.
# Манифест внутри AAB — protobuf, но строки прав лежат в нём как есть, поэтому
# ищем имя права в байтах (системного unzip на сервере нет).
python3 - "$AAB" <<'PY'
import sys, zipfile
path = sys.argv[1]
with zipfile.ZipFile(path) as bundle:
    data = bundle.read('base/manifest/AndroidManifest.xml')
if b'REQUEST_INSTALL_PACKAGES' in data:
    sys.exit('в AAB осталось REQUEST_INSTALL_PACKAGES — Play отклонит сборку')
print('манифест AAB: права на установку APK нет')
PY

mkdir -p "$DIST"
OUT="$DIST/samosval-play-$CODE.aab"
cp "$AAB" "$OUT"
SHA="$(sha256sum "$OUT" | cut -d' ' -f1)"
SIZE="$(stat -c%s "$OUT")"

python3 - "$DIST/play-info.json" "$CODE" "$NAME" "$SHA" "$SIZE" <<'PY'
import json, sys
out, code, name, sha, size = sys.argv[1:6]
with open(out, 'w', encoding='utf8') as fh:
    json.dump({
        "versionCode": int(code),
        "versionName": name,
        "sha256": sha,
        "bytes": int(size),
        "file": f"samosval-play-{code}.aab",
        "applicationId": "pro.iluxa.samosval",
        "channel": "play-closed-test",
    }, fh, ensure_ascii=False, indent=2)
    fh.write("\n")
PY

echo "AAB: $OUT"
echo "versionCode=$CODE versionName=$NAME"
echo "sha256=$SHA"
echo "Дальше: загрузить файл в Play Console → Тестирование → Закрытое тестирование."
