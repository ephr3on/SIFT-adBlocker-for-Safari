#!/bin/bash
# Unregisters and deletes every other copy of the app that macOS knows about (old Xcode builds,
# build folders, earlier installs, also under the app's former names), so Safari sees one copy.
# Usage: scripts/remove-other-copies.sh [path-to-keep]
# shellcheck disable=SC1091
source "$(dirname "$0")/config.sh"
# Resolve symlinks (/tmp is /private/tmp on macOS) so the copy to keep is recognised.
canon() { local d; d="$(cd "$1" 2>/dev/null && pwd -P)" && echo "$d" || echo "$1"; }
KEEP="${1:-}"
[[ -n "$KEEP" ]] && KEEP="$(canon "$KEEP")"
cd "$ROOT" || exit 1

candidates=()
# Copies the extension registry knows about (any app name, same bundle IDs).
while IFS= read -r p; do
  [[ -n "$p" ]] && candidates+=("${p%%/Contents/PlugIns/*}")
done < <(for id in $EXT_IDS; do
           pluginkit -m -v -i "$BUNDLE_PREFIX.$id" 2>/dev/null | grep -o '/[^	]*\.app/Contents/PlugIns/[^ 	]*'
         done | sort -u)
# Known build and install locations, for this name and former ones.
for slug in "$APP_SLUG" $LEGACY_SLUGS; do
  for p in "$ROOT/build/Release/$slug.app" "$ROOT/build/Debug/$slug.app" \
           "$HOME"/Library/Developer/Xcode/DerivedData/"$slug"-*/Build/Products/*/"$slug".app \
           "$HOME/Applications/$slug.app" "/Applications/$slug.app"; do
    [[ -d "$p" ]] && candidates+=("$p")
  done
done

for c in "${candidates[@]}"; do canon "$c"; done | sort -u | while IFS= read -r app; do
  [[ -z "$app" || "$app" == "$KEEP" ]] && continue
  echo "  removing old copy: $app"
  for ext in "$app"/Contents/PlugIns/*.appex; do pluginkit -r "$ext" 2>/dev/null || true; done
  "$LSREG" -u "$app" 2>/dev/null || true
  rm -rf "$app"
done
# Leftover build folders that Xcode registers.
rm -rf "$ROOT/build" 2>/dev/null || true
for slug in "$APP_SLUG" $LEGACY_SLUGS; do
  rm -rf "$HOME"/Library/Developer/Xcode/DerivedData/"$slug"-* 2>/dev/null || true
done
