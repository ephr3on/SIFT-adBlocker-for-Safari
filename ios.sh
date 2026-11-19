#!/bin/bash
# Builds the app for iPhone/iPad and installs it on a connected device (or a Simulator).
#   ./ios.sh              build, sign with your team and install on the iPhone/iPad connected
#                         by cable or on the same Wi-Fi (paired with this Mac before)
#   ./ios.sh --sim        build and install on the booted iOS Simulator (no signing needed)
#   ./ios.sh --build-only build and sign, don't install
# Same rule lists and extension code as the Mac version: run ./scripts/update-lists.sh (or let
# the weekly auto-update do it) first if you want the newest lists, then run this again.
#
# Signing uses the team saved in local.conf (by ./build.sh) or TEAM=ABCDE12345 ./ios.sh.
# With a free Apple ID ("Personal Team") the app stops opening after 7 days: run ./ios.sh again.
set -euo pipefail
cd "$(dirname "$0")"
# shellcheck disable=SC1091
source scripts/config.sh
command -v xcodebuild >/dev/null && xcodebuild -version >/dev/null 2>&1 || {
  echo "Full Xcode is required, with the iOS platform installed (Xcode → Settings → Components)."; exit 1; }

MODE=device
case "${1:-}" in
  --sim) MODE=sim ;;
  --build-only) MODE=build ;;
  "") ;;
  *) sed -n '2,11p' "$0"; exit 1 ;;
esac

if [[ "$MODE" != sim && -z "$TEAM" ]]; then
  echo "A signing team is needed for a real iPhone/iPad. Run once with: TEAM=ABCDE12345 ./ios.sh"
  echo "(Xcode → Settings → Accounts shows your team ID; a free Apple ID works.)"; exit 1
fi

if [[ ! -s Blockers/Ads/blockerList.json || ! -s App/stats.json || ! -s WebExtension/Resources/generated/registry.json ]]; then
  echo "First build: downloading and compiling the filter lists…"
  ./update-lists.sh --no-hint
fi
# Keep the Xcode project in step with project.conf, local.conf and the files on disk.
python3 scripts/generate-xcodeproj.py >/dev/null

WORK="$(cd "$(mktemp -d /tmp/"$APP_SLUG"-ios.XXXXXX)" && pwd -P)"
LOG="$WORK/build.log"
DEST=() ; UDID="" ; DEVID=""

if [[ "$MODE" == device ]]; then
  # Find a paired iPhone/iPad. devicectl gives both its CoreDevice id (for installing) and
  # the UDID (for xcodebuild, which also registers the device with your team if needed).
  JSON="$WORK/devices.json"
  xcrun devicectl list devices --json-output "$JSON" >/dev/null 2>&1 || true
  INFO="$(python3 - "$JSON" <<'EOF' || true
import json, sys
try: devs = json.load(open(sys.argv[1]))["result"]["devices"]
except Exception: devs = []
ok = [d for d in devs if d.get("hardwareProperties", {}).get("platform") in ("iOS", "iPadOS")]
ok.sort(key=lambda d: d.get("connectionProperties", {}).get("tunnelState") != "connected")
if ok:
    d = ok[0]
    print(d["identifier"], d["hardwareProperties"].get("udid", ""), d.get("deviceProperties", {}).get("name", "device").replace(" ", "_"))
EOF
)"
  read -r DEVID UDID NAME <<< "$INFO" || true
  if [[ -z "$DEVID" ]]; then
    echo "No iPhone/iPad found. Connect it by cable, unlock it, tap Trust, then run ./ios.sh again."
    echo "First time: open Xcode → Window → Devices and Simulators once so the device gets paired,"
    echo "and turn on Settings → Privacy & Security → Developer Mode on the device."
    exit 1
  fi
  echo "Device: ${NAME//_/ } ($UDID)"
  DEST=(-destination "id=$UDID")
fi

if [[ "$MODE" == sim ]]; then
  SIGN=(CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY="-" DEVELOPMENT_TEAM="")
  SDK=(-sdk iphonesimulator)
  CFG=Debug
else
  SIGN=(CODE_SIGN_STYLE=Automatic CODE_SIGN_IDENTITY="Apple Development" DEVELOPMENT_TEAM="$TEAM"
        -allowProvisioningUpdates -allowProvisioningDeviceRegistration)
  SDK=(-sdk iphoneos)
  CFG=Release
fi

echo "Building for iOS… (log: $LOG)"
if [[ ${#DEST[@]} -gt 0 ]]; then
  BUILD=(-scheme "$APP_SLUG iOS" "${DEST[@]}")
else
  BUILD=(-target "$APP_SLUG iOS" "${SDK[@]}")
fi
if ! xcodebuild -project "$PROJECT" "${BUILD[@]}" -configuration "$CFG" \
     SYMROOT="$WORK/products" OBJROOT="$WORK/obj" BUNDLE_PREFIX="$BUNDLE_PREFIX" "${SIGN[@]}" build >"$LOG" 2>&1; then
  grep -E "error:|Provisioning|No profiles|device" "$LOG" | sort -u | head -20
  echo "Build failed. See $LOG"
  echo "If signing failed: open $APP_SLUG.xcodeproj in Xcode once, pick the scheme"
  echo "'$APP_SLUG iOS', select your device and press Run; Xcode then sets up the profiles."
  exit 1
fi
APP="$(find "$WORK/products" -maxdepth 2 -name "$APP_SLUG.app" -path "*iphone*" | head -1)"
[[ -d "$APP" ]] || { echo "Built app not found in $WORK/products"; exit 1; }
echo "Built: $APP ($(ls "$APP/PlugIns" | wc -l | tr -d ' ') extensions)"

case "$MODE" in
  build)
    OUT="$PWD/build-ios"; rm -rf "$OUT"; mkdir -p "$OUT"; cp -R "$APP" "$OUT/"
    echo "Copied to $OUT/$APP_SLUG.app" ;;
  sim)
    xcrun simctl list devices booted | grep -q Booted || {
      echo "No Simulator is running. Start one (open -a Simulator) and run ./ios.sh --sim again."; exit 1; }
    xcrun simctl install booted "$APP"
    xcrun simctl launch booted "$BUNDLE_PREFIX" >/dev/null || true
    echo "Installed on the Simulator." ;;
  device)
    xcrun devicectl device install app --device "$DEVID" "$APP"
    xcrun devicectl device process launch --device "$DEVID" "$BUNDLE_PREFIX" >/dev/null 2>&1 || \
      echo "Installed. If it doesn't open: Settings → General → VPN & Device Management → trust your developer app."
    ;;
esac
rm -rf "$WORK"

[[ "$MODE" == build ]] && exit 0
cat <<EOF

Next, on the iPhone/iPad:
  1. Settings → Apps → Safari → Extensions: turn on every "$APP_NAME – …" blocker.
  2. Open "$APP_NAME – Advanced", turn it on, set All Websites → Allow.
  3. In Safari, the puzzle-piece / aA menu → Advanced: pause a site, pick an element, unlock a page.
EOF
