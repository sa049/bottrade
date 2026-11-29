#!/usr/bin/env bash
# Builds android/tickdeck.apk — a WebView shell for the TickDeck desk.
# Needs the Android SDK (ANDROID_HOME) and a JDK; no Gradle.
set -euo pipefail

cd "$(dirname "$0")"

SDK="${ANDROID_HOME:-/opt/android-sdk}"
BT="$SDK/build-tools/34.0.0"
AJAR="$SDK/platforms/android-34/android.jar"
OUT=build

[ -x "$BT/aapt2" ] || { echo "aapt2 missing: install build-tools;34.0.0 into $SDK" >&2; exit 1; }
[ -f "$AJAR" ] || { echo "android.jar missing: install platforms;android-34 into $SDK" >&2; exit 1; }

rm -rf "$OUT"
mkdir -p "$OUT/classes" "$OUT/dex" "$OUT/res"

echo "== javac"
javac -nowarn -source 8 -target 8 -bootclasspath "$AJAR" -classpath "$AJAR" \
  -d "$OUT/classes" $(find src -name '*.java')

echo "== d8"
"$BT/d8" --lib "$AJAR" --min-api 24 --output "$OUT/dex" \
  $(find "$OUT/classes" -name '*.class')

echo "== aapt2"
"$BT/aapt2" compile --dir res -o "$OUT/res/resources.zip"
"$BT/aapt2" link -o "$OUT/unsigned.apk" -I "$AJAR" \
  --manifest AndroidManifest.xml -R "$OUT/res/resources.zip" \
  --min-sdk-version 24 --target-sdk-version 34 \
  --version-code 1 --version-name 1.0 --auto-add-overlay

echo "== dex into apk"
( cd "$OUT/dex" && zip -q -X ../unsigned.apk classes.dex )

echo "== zipalign"
"$BT/zipalign" -f -p 4 "$OUT/unsigned.apk" "$OUT/aligned.apk"

echo "== sign"
if [ ! -f tickdeck-release.jks ]; then
  keytool -genkeypair -keystore tickdeck-release.jks -alias tickdeck \
    -storepass tickdeck -keypass tickdeck -keyalg RSA -keysize 2048 -validity 10950 \
    -dname "CN=TickDeck, O=ML AI Code, C=ID" >/dev/null 2>&1
fi
"$BT/apksigner" sign --ks tickdeck-release.jks --ks-key-alias tickdeck \
  --ks-pass pass:tickdeck --key-pass pass:tickdeck \
  --out tickdeck.apk "$OUT/aligned.apk"

"$BT/apksigner" verify --print-certs tickdeck.apk | head -3
ls -l tickdeck.apk
