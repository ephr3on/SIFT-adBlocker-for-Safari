#!/bin/bash
# Checks that every extension is registered exactly once with macOS (from the copy in
# ~/Applications) and repairs it if not. Run with Safari closed. Paste its output into a bug
# report if Safari doesn't list the extensions or lists them twice.
# shellcheck disable=SC1091
source "$(dirname "$0")/config.sh"
APP="$INSTALLED"

echo "== System"
sw_vers 2>/dev/null | sed 's/^/  /'
echo "  Safari $(defaults read /Applications/Safari.app/Contents/Info CFBundleShortVersionString 2>/dev/null || echo '?')"
echo "  $APP_NAME $VERSION, bundle IDs $BUNDLE_PREFIX.*, $( [[ -n "$TEAM" ]] && echo "signed (team set)" || echo unsigned)"
echo

[[ -d "$APP" ]] || { echo "Not installed at $APP — run ./build.sh first."; exit 1; }
if pgrep -x Safari >/dev/null; then echo "Please quit Safari (⌘Q) first, then run this again."; exit 1; fi

show() {
  for id in $EXT_IDS; do
    paths=$(pluginkit -m -v -i "$BUNDLE_PREFIX.$id" 2>/dev/null | grep -o '/[^	]*\.appex' | sort -u)
    n=$(printf '%s' "$paths" | grep -c . || true)
    printf "  %-18s %s registered\n" "$id" "$n"
    # Paths shortened to ~ so the output can be shared without your user name.
    printf '%s\n' "$paths" | sed "/^$/d; s|^$HOME|~|; s/^/      /"
  done
}

echo "== Before"; show
echo
echo "Re-registering from ~/Applications/$APP_SLUG.app …"
pkill -x "$APP_SLUG" 2>/dev/null || true
"$LSREG" -f -R "$APP" >/dev/null 2>&1 || true
for ext in "$APP"/Contents/PlugIns/*.appex; do
  pluginkit -a "$ext" 2>/dev/null || true
done
sleep 2
for id in $EXT_IDS; do
  pluginkit -e use -i "$BUNDLE_PREFIX.$id" 2>/dev/null || true
done
sleep 1
echo
echo "== After"; show
echo
echo "Every line should say 1 registered, pointing into ~/Applications."
echo "Now open Safari → Settings → Extensions, tick all $APP_NAME entries,"
echo "then open the $APP_NAME app and click Reload Rules."
open "$APP"
