#!/usr/bin/env bash
# Local Android build + install (no EAS). Usage:
#   scripts/android.sh build [x86_64|arm64-v8a]   # default x86_64 (emulator)
#   scripts/android.sh install                    # installs the last build on the adb device
#   scripts/android.sh emulator                   # boots the hoff_e2e AVD headless (creates it once)
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$ROOT/scripts/dev-env.sh"
# Native (CMake/ninja) object paths blow past Windows' 260-char limit from the real checkout path
# (and node resolves subst/junction drives back to it), so builds run in a short mirror: C:\hb\m.
BUILD_DIR=/c/hb/m
APK="$BUILD_DIR/android/app/build/outputs/apk/release/app-release.apk"
AVD=hoff_e2e
IMAGE="system-images;android-36;google_apis;x86_64"

case "${1:-build}" in
  build)
    ABI="${2:-x86_64}"
    mkdir -p "$BUILD_DIR"
    # robocopy exit codes < 8 mean success.
    SRC="$(cygpath -w "$ROOT/mobile")"; DST="$(cygpath -w "$BUILD_DIR")"
    # Exclude only the top-level generated native dirs (a bare name would also skip node_modules/*/android).
    robocopy.exe "$SRC" "$DST" //MIR //XD "$SRC\android" "$SRC\ios" "$SRC\.expo" "$DST\android" "$DST\ios" //NFL //NDL //NJH //NJS //NP >/dev/null || [ $? -lt 8 ]
    cd "$BUILD_DIR"
    # Regenerates android/ from app.json + config plugins (copies plugins/android/*.kt).
    CI=1 npx expo prebuild -p android --no-install >/dev/null
    cd android
    # No resident Gradle/Kotlin daemons afterwards: they held ~6 GB and starved the machine.
    ./gradlew assembleRelease -PreactNativeArchitectures="$ABI" --no-daemon -Pkotlin.compiler.execution.strategy=in-process --console=plain -q
    ls -la "$APK"
    ;;
  install)
    adb install -r "$APK"
    ;;
  emulator)
    if ! avdmanager.bat list avd -c | grep -qx "$AVD"; then
      echo no | avdmanager.bat create avd -n "$AVD" -k "$IMAGE" -d pixel_7 >/dev/null
    fi
    if ! adb devices | grep -q emulator-; then
      (emulator.exe -avd "$AVD" -no-window -no-audio -no-boot-anim -no-snapshot-save -gpu swiftshader_indirect >/dev/null 2>&1 &)
    fi
    adb wait-for-device
    until [ "$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = "1" ]; do sleep 2; done
    adb shell settings put global window_animation_scale 0
    adb shell settings put global transition_animation_scale 0
    adb shell settings put global animator_duration_scale 0
    echo "emulator ready"
    ;;
  *) echo "unknown command $1"; exit 1 ;;
esac
