#!/bin/bash
# Downloads every list in lists.conf into a cache folder (default: .cache/lists).
# Also downloads the scriptlet library: uBlock Origin's own scriptlets (built from its source)
# plus Brave's packaged copy as a fallback and for surrogate scripts.
# A list that fails to download keeps its previous cached copy, if any.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
CACHE="${1:-.cache/lists}"
mkdir -p "$CACHE"
RESOURCES_URL="https://raw.githubusercontent.com/brave/adblock-rust/master/data/brave/brave-resources.json"

fetch() { # name url (a URL, or a path starting with ./ inside the project)
  local tmp="$CACHE/$1.tmp"
  if [[ "$2" == ./* ]]; then
    if cp "$2" "$CACHE/$1" 2>/dev/null; then echo "  ok      $1 (local)"; else echo "  MISSING $1 ($2 not found)"; fi
    return
  fi
  if curl -fsSL --retry 2 --max-time 120 "$2" -o "$tmp" && [ -s "$tmp" ]; then
    mv "$tmp" "$CACHE/$1"; echo "  ok      $1"
  else
    rm -f "$tmp"
    if [ -s "$CACHE/$1" ]; then echo "  cached  $1 (download failed, using previous copy)"
    else echo "  MISSING $1 (download failed)"; fi
  fi
}

echo "Downloading filter lists into $CACHE"
grep -v '^[[:space:]]*#' lists.conf | awk 'NF>=4 {print $3, $4}' | while read -r name url; do
  fetch "$name.txt" "$url"
  # uBlock Origin lists pull in sub-lists with "!#include <file>" (relative to the list URL).
  if [ -s "$CACHE/$name.txt" ]; then
    grep -E '^!#include +[^ ]+' "$CACHE/$name.txt" | awk '{print $2}' | tr -d '\r' | while read -r inc; do
      fetch "$name.txt__$(echo "$inc" | tr '/' '_')" "${url%/*}/$inc"
    done
  fi
done
fetch "resources.json" "$RESOURCES_URL"

# uBlock Origin's own scriptlets, from its latest release, so they match uBO's filter lists.
# The sources are fetched by following their imports from resources/scriptlets.js, then
# turned into ubo-scriptlets.json. If anything fails, the previous copy (or Brave's) is used.
fetch_ubo_scriptlets() {
  local tag base dir out queue file spec target
  tag="$(curl -fsSI --max-time 30 https://github.com/gorhill/uBlock/releases/latest 2>/dev/null | tr -d '\r' \
         | awk 'tolower($1)=="location:" {print $2}' | sed 's#.*/tag/##')"
  [ -n "$tag" ] || tag="master"
  base="https://raw.githubusercontent.com/gorhill/uBlock/$tag/src/js"
  dir="$(mktemp -d)"; out="$CACHE/ubo-scriptlets.json"
  queue="resources/scriptlets.js"
  while [ -n "$queue" ]; do
    file="${queue%% *}"; [ "$queue" = "$file" ] && queue="" || queue="${queue#* }"
    [ -s "$dir/$file" ] && continue
    mkdir -p "$dir/$(dirname "$file")"
    curl -fsSL --retry 2 --max-time 60 "$base/$file" -o "$dir/$file" || { echo "  cached  ubo-scriptlets (download of $file failed)"; rm -rf "$dir"; return; }
    for spec in $(grep -oE "(from|import)[[:space:]]*'[.][^']+'" "$dir/$file" | sed -E "s/.*'(.*)'/\1/"); do
      target="$(dirname "$file")/$spec"
      while [[ "$target" == *"/./"* ]]; do target="${target//\/.\//\/}"; done
      while [[ "$target" =~ [^/]+/\.\./ ]]; do target="$(echo "$target" | sed -E 's#[^/]+/\.\./##')"; done
      target="${target#./}"
      [ -s "$dir/$target" ] || queue="$queue $target"
      queue="${queue# }"
    done
  done
  if command -v osascript >/dev/null; then
    osascript -l JavaScript scripts/build-ubo-scriptlets.js "$dir" "$out.tmp" >/dev/null 2>"$dir/err.txt"
  elif command -v node >/dev/null; then
    node scripts/build-ubo-scriptlets.js "$dir" "$out.tmp" >/dev/null 2>"$dir/err.txt"
  fi
  if [ -s "$out.tmp" ]; then mv "$out.tmp" "$out"; echo "  ok      ubo-scriptlets ($tag)"
  else rm -f "$out.tmp"; echo "  cached  ubo-scriptlets (build failed: $(head -c 200 "$dir/err.txt" 2>/dev/null))"; fi
  rm -rf "$dir"
}
fetch_ubo_scriptlets
