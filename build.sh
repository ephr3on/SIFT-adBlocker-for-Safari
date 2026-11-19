#!/bin/bash
# Builds the app (8 content blockers + the Advanced web extension) and installs it to
# ~/Applications, making sure it is the ONLY registered copy (duplicates make Safari list
# every extension twice and fail randomly).
#
#   ./build.sh                  unsigned build ("Allow unsigned extensions" needed in Safari)
#   TEAM=ABCDE12345 ./build.sh  signed with your Apple ID team (a free Apple ID works);
#                               the team is remembered in local.conf for later builds
#
# On the first run it also downloads and compiles the filter lists (needs Rust: rustup.rs).
set -euo pipefail
cd "$(dirname "$0")"
# shellcheck disable=SC1091
source scripts/config.sh
command -v xcodebuild >/dev/null && xcodebuild -version >/dev/null 2>&1 || {
  echo "Full Xcode is required (free on the Mac App Store). After installing it, run:"
  echo "  sudo xcode-select -s /Applications/Xcode.app"; exit 1; }

# The compiled rules aren't in the repository: build them once.
if [[ ! -s Blockers/Ads/blockerList.json || ! -s App/stats.json || ! -s WebExtension/Resources/generated/registry.json ]]; then
  echo "First build: downloading and compiling the filter lists…"
  ./update-lists.sh --no-hint
fi

# Keep the Xcode project in step with project.conf, local.conf and the files on disk.
python3 scripts/generate-xcodeproj.py >/dev/null

SIGN=(CODE_SIGN_IDENTITY="-" CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM="")
if [[ -n "$TEAM" ]]; then
  echo "Signing with team $TEAM (bundle IDs $BUNDLE_PREFIX.*)"
  SIGN=(CODE_SIGN_STYLE=Automatic CODE_SIGN_IDENTITY="Apple Development" DEVELOPMENT_TEAM="$TEAM" -allowProvisioningUpdates)
fi

# Build outside the project so the build products don't stay registered with macOS.
WORK="$(cd "$(mktemp -d /tmp/"$APP_SLUG"-build.XXXXXX)" && pwd -P)"
LOG="$WORK/build.log"
echo "Building ${APP_NAME} ${VERSION}… (log: ${LOG})"
if ! xcodebuild -project "$PROJECT" -target "$APP_SLUG" -configuration Release \
     SYMROOT="$WORK/products" OBJROOT="$WORK/obj" BUNDLE_PREFIX="$BUNDLE_PREFIX" "${SIGN[@]}" build >"$LOG" 2>&1; then
  grep -E "error:" "$LOG" | sort -u | head -20
  echo "Build failed. See $LOG"; exit 1
fi
BUILT="$WORK/products/Release/$APP_SLUG.app"

for name in "$APP_SLUG" $LEGACY_SLUGS; do pkill -x "$name" 2>/dev/null || true; done
bash scripts/remove-other-copies.sh "$BUILT"

mkdir -p "$HOME/Applications"
# Shared folder for the list of paused sites (the sandboxed parts can't create it themselves).
mkdir -p "$SHARED_DIR"
for old in $LEGACY_SLUGS; do
  legacy="$HOME/Library/Application Support/$old/paused-sites.json"
  [[ -f "$legacy" && ! -f "$SHARED_DIR/paused-sites.json" ]] && cp "$legacy" "$SHARED_DIR/"
done
rm -rf "$INSTALLED"
cp -R "$BUILT" "$INSTALLED"
# The temporary build copy was registered by Xcode too: unregister it before deleting.
for ext in "$BUILT"/Contents/PlugIns/*.appex; do pluginkit -r "$ext" 2>/dev/null || true; done
"$LSREG" -u "$BUILT" 2>/dev/null || true
rm -rf "$WORK"

"$LSREG" -f "$INSTALLED" || true
for ext in "$INSTALLED"/Contents/PlugIns/*.appex; do pluginkit -a "$ext" 2>/dev/null || true; done
sleep 1

count() { pluginkit -m -v -i "$BUNDLE_PREFIX.$1" 2>/dev/null | grep -c "\.appex" || true; }
# macOS can take a few seconds to list a freshly installed (especially team-signed) copy.
missing=0
for _ in 1 2 3 4 5 6 7 8 9 10; do
  missing=0
  for id in $EXT_IDS; do [[ "$(count "$id")" -eq 0 ]] && missing=1; done
  [[ $missing -eq 0 ]] && break
  sleep 1
done
echo
echo "Registered copies (each extension should appear exactly once):"
dups=0
for id in $EXT_IDS; do
  n=$(count "$id")
  printf "  %-18s %s\n" "$id" "$n"
  [[ "$n" -gt 1 ]] && dups=1
done
if [[ $missing -eq 1 ]]; then
  echo "  (0 = not listed yet. That's normal right after installing; the app itself is the"
  echo "   reliable check: every extension should show On after you open it.)"
fi
if [[ $dups -eq 1 ]]; then
  echo "WARNING: duplicates remain. Quit Safari and run: scripts/doctor.sh"
fi

echo
echo "Installed to ~/Applications/$APP_SLUG.app"
if [[ -z "${AUTO_UPDATE:-}" ]]; then   # set by scripts/auto-update.sh, which reloads Safari itself
  open "$INSTALLED"
  echo "Quit Safari completely (⌘Q) and reopen it so it picks up the single copy."
fi
