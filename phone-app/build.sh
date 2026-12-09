#!/usr/bin/env bash
# Build the app with the Android SDK and JDK that ship with Unity (no Gradle,
# nothing downloaded). Creates the signing key on first run.
#   build.sh            build/skoobi-phone.apk, debuggable: the owner reaches its
#                       files with adb run-as (the Rokid station runs this one)
#   build.sh --release  build/skoobi-phone-release.apk, not debuggable: for
#                       other people's phones, where nobody should reach its
#                       files (the bot token, the ChatGPT sign-in)
#
# proot and its loader go in as native libraries (jniLibs/arm64-v8a/lib*.so):
# Android extracts those to a folder apps may run programs from, which their
# files folder is not (see AndroidManifest.xml).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
UNITY_ANDROID="${UNITY_ANDROID:-/Applications/Unity/Hub/Editor/6000.3.29f1/PlaybackEngines/AndroidPlayer}"
SDK="$UNITY_ANDROID/SDK"
BUILD_TOOLS="$SDK/build-tools/36.0.0"
ANDROID_JAR="$SDK/platforms/android-34/android.jar"
export JAVA_HOME="$UNITY_ANDROID/OpenJDK"
export PATH="$JAVA_HOME/bin:$PATH"

VERSION_CODE=31
VERSION_NAME=0.7.15

MODE=debug
case "${1:-}" in
  "") ;;
  --release) MODE=release ;;
  *) echo "usage: build.sh [--release]" >&2; exit 2 ;;
esac
DEBUG_FLAG="--debug-mode"
NAME=skoobi-phone
if [[ $MODE == release ]]; then
  DEBUG_FLAG=""
  NAME=skoobi-phone-release
fi

OUT="$HERE/build/work-$MODE"
APK="$HERE/build/$NAME.apk"
SIGNING="$HERE/signing"
rm -rf "$OUT"
mkdir -p "$OUT/classes"

if [[ ! -f "$SIGNING/phone.keystore" ]]; then
  mkdir -p "$SIGNING"
  chmod 700 "$SIGNING"
  (umask 077; openssl rand -hex 24 > "$SIGNING/password.txt")
  keytool -genkeypair -keystore "$SIGNING/phone.keystore" -storetype PKCS12 \
    -alias phone -keyalg RSA -keysize 3072 -validity 36500 \
    -dname "CN=Skoobi Phone" \
    -storepass:file "$SIGNING/password.txt" -keypass:file "$SIGNING/password.txt"
  chmod 600 "$SIGNING/phone.keystore"
fi

# Resources first: linking them writes R.java, which the code uses.
"$BUILD_TOOLS/aapt2" compile --dir "$HERE/res" -o "$OUT/res.zip"
"$BUILD_TOOLS/aapt2" link -o "$OUT/unsigned.apk" -I "$ANDROID_JAR" \
  --manifest "$HERE/AndroidManifest.xml" -A "$HERE/assets" --java "$OUT/gen" \
  --min-sdk-version 26 --target-sdk-version 34 $DEBUG_FLAG \
  --version-code "$VERSION_CODE" --version-name "$VERSION_NAME" \
  "$OUT/res.zip"
javac -source 8 -target 8 -encoding UTF-8 -Xlint:-options \
  -bootclasspath "$ANDROID_JAR" -d "$OUT/classes" \
  $(find "$HERE/src" "$OUT/gen" -name '*.java')
"$BUILD_TOOLS/d8" --release --min-api 26 --lib "$ANDROID_JAR" \
  --output "$OUT" $(find "$OUT/classes" -name '*.class')
(cd "$OUT" && zip -q unsigned.apk classes.dex)
mkdir -p "$OUT/native/lib"
cp -R "$HERE/jniLibs/arm64-v8a" "$OUT/native/lib/"
(cd "$OUT/native" && zip -q -r ../unsigned.apk lib)
"$BUILD_TOOLS/zipalign" -f -p 4 "$OUT/unsigned.apk" "$OUT/aligned.apk"
# No v4 signature: without the .idsig file adb installs the whole APK at once.
"$BUILD_TOOLS/apksigner" sign --ks "$SIGNING/phone.keystore" \
  --ks-pass "file:$SIGNING/password.txt" --v4-signing-enabled false \
  --out "$APK" "$OUT/aligned.apk"
"$BUILD_TOOLS/apksigner" verify "$APK"
rm -rf "$OUT"
echo "built: $APK ($MODE)"
