# Sourced by the shell scripts: reads project.conf (shared) and local.conf (your machine:
# signing team and bundle ID prefix; not committed) and derives common paths.
# TEAM=ABCDE12345 in the environment overrides local.conf and is saved there.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
_ENV_TEAM="${TEAM:-}"
TEAM=""
# shellcheck disable=SC1091
source "$ROOT/project.conf"
DEFAULT_BUNDLE_PREFIX="$BUNDLE_PREFIX"
# shellcheck disable=SC1091
[[ -f "$ROOT/local.conf" ]] && source "$ROOT/local.conf"

save_local() { # KEY VALUE: set one line in local.conf
  local f="$ROOT/local.conf" tmp
  tmp="$(mktemp)"
  [[ -f "$f" ]] && grep -v "^$1=" "$f" > "$tmp" || echo "# Settings for this Mac only (not committed). See project.conf." > "$tmp"
  echo "$1=\"$2\"" >> "$tmp"
  mv "$tmp" "$f"
}

# Older checkouts kept the team in .signing-team.
if [[ -z "$TEAM" && -s "$ROOT/.signing-team" ]]; then
  TEAM="$(tr -d '[:space:]' < "$ROOT/.signing-team")"; save_local TEAM "$TEAM"
fi
if [[ -n "$_ENV_TEAM" && "$_ENV_TEAM" != "$TEAM" ]]; then TEAM="$_ENV_TEAM"; save_local TEAM "$TEAM"; fi
# Signed builds need a bundle ID prefix nobody else uses: derive one from the team once.
if [[ -n "$TEAM" && "$BUNDLE_PREFIX" == "$DEFAULT_BUNDLE_PREFIX" ]]; then
  BUNDLE_PREFIX="dev.$(echo "$TEAM" | tr '[:upper:]' '[:lower:]').$(echo "$APP_SLUG" | tr '[:upper:]' '[:lower:]')"
  save_local BUNDLE_PREFIX "$BUNDLE_PREFIX"
fi

PROJECT="$ROOT/$APP_SLUG.xcodeproj"
INSTALLED="$HOME/Applications/$APP_SLUG.app"
SHARED_DIR="$HOME/Library/Application Support/$APP_SLUG"
LSREG=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
EXT_IDS="AdsBlocker PrivacyBlocker SecurityBlocker CookiesBlocker AnnoyancesBlocker RegionalBlocker DNSBlocker CustomBlocker Advanced"
# Names this app was installed under before (removed when installing, so Safari sees one copy).
LEGACY_SLUGS="AdblockSafari"
export TEAM BUNDLE_PREFIX APP_NAME APP_SLUG VERSION
