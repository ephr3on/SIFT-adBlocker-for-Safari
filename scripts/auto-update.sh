#!/bin/bash
# Weekly automatic updates: download the latest filter lists and uBlock Origin scriptlets,
# recompile, rebuild and reinstall the app, and have Safari recompile the blockers.
# Nothing is rebuilt when the lists didn't change, and nothing is installed unless
# scripts/test-all.sh passes (otherwise the previous rules are put back).
#
#   scripts/auto-update.sh install     schedule it (Sundays 11:23, or at the next wake-up)
#   scripts/auto-update.sh uninstall   remove the schedule
#   scripts/auto-update.sh status      show the schedule and the end of the log
#   scripts/auto-update.sh run         do one update now (what the schedule runs)
#
# Needs Xcode and Rust (https://rustup.rs). Log: ~/Library/Logs/<app>/update.log
set -uo pipefail
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
# shellcheck disable=SC1091
source "$(dirname "$0")/config.sh"
LABEL="$BUNDLE_PREFIX.update"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOGDIR="$HOME/Library/Logs/$APP_SLUG"
LOG="$LOGDIR/update.log"
APP="$INSTALLED"

notify() { osascript -e "display notification \"$1\" with title \"$APP_NAME\"" >/dev/null 2>&1 || true; }

fingerprint() { # everything the build ships that the lists produce
  find "$ROOT/Blockers" "$ROOT/WebExtension/Resources/generated" -type f \( -name '*.json' -o -name '*.js' \) \
    ! -name stats.json -print0 2>/dev/null | sort -z | xargs -0 cat 2>/dev/null | shasum | cut -d' ' -f1
}

protected_location() {
  case "$ROOT/" in
    "$HOME/Downloads/"*|"$HOME/Desktop/"*|"$HOME/Documents/"*) return 0 ;;
  esac
  return 1
}

do_run() {
  mkdir -p "$LOGDIR"
  # Keep the log short.
  [ -f "$LOG" ] && tail -n 2000 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
  exec >>"$LOG" 2>&1
  echo
  echo "=== $(date '+%Y-%m-%d %H:%M:%S') update"
  local lock="$LOGDIR/.lock"
  if ! mkdir "$lock" 2>/dev/null; then echo "another update is running"; return 0; fi
  trap 'rmdir "$lock" 2>/dev/null' RETURN

  cd "$ROOT" || { echo "project folder missing: $ROOT"; notify "Update failed: project folder missing."; return 1; }
  command -v cargo >/dev/null || { echo "Rust not installed"; notify "Update skipped: install Rust (rustup.rs)."; return 1; }

  local before after snapshot="$LOGDIR/last-good.tgz"
  before="$(fingerprint)"
  # Keep the current (working) rules, to put back if the new ones fail the tests.
  tar -czf "$snapshot" Blockers/*/blockerList.json WebExtension/Resources/generated App/stats.json 2>/dev/null
  restore() { tar -xzf "$snapshot" && echo "restored the previous rules"; }
  if ! ./update-lists.sh; then restore; notify "Update failed while downloading or converting lists. See the log."; return 1; fi
  after="$(fingerprint)"
  if [ "$before" = "$after" ] && [ -d "$APP" ]; then
    echo "no changes in the lists, nothing to rebuild"
    return 0
  fi
  # Don't install anything that breaks: the same checks as scripts/test-all.sh.
  if ! bash scripts/test-all.sh --no-rebuild; then
    restore
    notify "New filter lists held back: a check failed. You keep last week's rules. See the log."
    return 1
  fi

  if ! AUTO_UPDATE=1 ./build.sh; then notify "Update failed while building. See the log."; return 1; fi

  # Let Safari recompile the new rules (the app does it headlessly, then quits).
  open -g -j -a "$APP" --args --reload-and-quit
  for _ in $(seq 1 120); do sleep 5; pgrep -x "$APP_SLUG" >/dev/null || break; done
  echo "done"
  notify "Filter lists updated."
}

do_install() {
  if protected_location; then
    echo "macOS doesn't let background jobs read ~/Downloads, ~/Desktop or ~/Documents,"
    echo "so the project has to live somewhere else for automatic updates."
    local target="$HOME/Developer/$APP_SLUG"
    if [ -e "$target" ]; then echo "Please move this folder out of $(dirname "$ROOT") yourself, then run install again."; exit 1; fi
    read -r -p "Move it to $target now? [y/N] " answer
    [[ "$answer" =~ ^[Yy] ]] || { echo "Not installed."; exit 1; }
    mkdir -p "$HOME/Developer"
    mv "$ROOT" "$target" || exit 1
    echo "Moved. From now on the project is in: $target"
    exec bash "$target/scripts/auto-update.sh" install
  fi
  command -v xcodebuild >/dev/null || { echo "Xcode is required."; exit 1; }
  command -v cargo >/dev/null || echo "Note: Rust isn't installed yet; updates will be skipped until it is: curl https://sh.rustup.rs -sSf | sh"
  if [ -z "$TEAM" ]; then
    echo "Note: no signing team saved. Run once: TEAM=<your Team ID> ./build.sh"
    echo "      (otherwise each update produces an unsigned build)."
  fi
  mkdir -p "$(dirname "$PLIST")" "$LOGDIR"
  cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>$LABEL</string>
	<key>ProgramArguments</key>
	<array>
		<string>/bin/bash</string>
		<string>$ROOT/scripts/auto-update.sh</string>
		<string>run</string>
	</array>
	<key>StartCalendarInterval</key>
	<dict><key>Weekday</key><integer>0</integer><key>Hour</key><integer>11</integer><key>Minute</key><integer>23</integer></dict>
	<key>ProcessType</key><string>Background</string>
	<key>LowPriorityIO</key><true/>
	<key>Nice</key><integer>10</integer>
	<key>StandardOutPath</key><string>$LOGDIR/launchd.log</string>
	<key>StandardErrorPath</key><string>$LOGDIR/launchd.log</string>
</dict>
</plist>
PLIST
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST" || { echo "launchctl failed"; exit 1; }
  echo "Installed: lists update every Sunday at 11:23 (or at the next wake-up if the Mac was asleep)."
  echo "Run one now with: $ROOT/scripts/auto-update.sh run   (log: $LOG)"
}

do_uninstall() {
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "Automatic updates removed."
}

do_status() {
  if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
    echo "Scheduled: every Sunday 11:23 ($PLIST)"
    launchctl print "gui/$(id -u)/$LABEL" | grep -E "last exit code|state =" | sed 's/^\s*/  /'
  else
    echo "Not scheduled. Install with: $0 install"
  fi
  [ -f "$LOG" ] && { echo; echo "Last log lines:"; tail -n 15 "$LOG"; }
}

case "${1:-}" in
  install) do_install ;;
  uninstall) do_uninstall ;;
  status) do_status ;;
  run) do_run ;;
  *) sed -n '2,11p' "$0"; exit 1 ;;
esac
