#!/bin/bash
# One command that checks everything before you trust a build:
#   1. converter unit tests            (cargo test)
#   2. rebuild of all generated rules  (from the downloaded lists in .cache/lists)
#   3. real-WebKit checks              (every blocker compiles; DNR rule sets; the uBO Lite test
#                                       page with blockers + extension scripts; real sites like
#                                       YouTube/Google must not come up blank)
#   4. the macOS and iOS apps compile  (unsigned, in a temporary folder)
#   5. JavaScript behaviour tests      (only if Node.js is installed; jsdom is fetched once)
#
#   scripts/test-all.sh               everything
#   scripts/test-all.sh --no-rebuild  test the current outputs as they are
#   scripts/test-all.sh --offline     skip the test page and real sites (no network)
# Exit code 0 = all passed. The weekly auto-update runs this before installing anything.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
# shellcheck disable=SC1091
source scripts/config.sh
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
REBUILD=1; OFFLINE=""
for a in "$@"; do
  case "$a" in
    --no-rebuild) REBUILD=0 ;;
    --offline) OFFLINE="--offline" ;;
    *) sed -n '2,15p' "$0"; exit 2 ;;
  esac
done

FAILED=()
step() { echo; echo "== $1"; }
result() { # name exit-code
  if [ "$2" -eq 0 ]; then echo "-> $1: OK"; else echo "-> $1: FAILED"; FAILED+=("$1"); fi
}

step "Converter unit tests"
if command -v cargo >/dev/null; then
  cargo test --quiet --release --manifest-path converter/Cargo.toml 2>&1 | grep -E "test result|panicked|error" ; result "converter tests" "${PIPESTATUS[0]}"
else
  echo "Rust not installed: skipped (https://rustup.rs)"
fi

if [ $REBUILD -eq 1 ]; then
  step "Rebuild rules from the downloaded lists"
  if [ ! -d .cache/lists ] || [ -z "$(ls -A .cache/lists 2>/dev/null)" ]; then
    bash scripts/download-lists.sh .cache/lists
  fi
  if command -v cargo >/dev/null; then
    cargo build --quiet --release --manifest-path converter/Cargo.toml && \
      converter/target/release/abcompile lists.conf .cache/lists . 2>&1 | grep -E "^blocker|^total|DNR|scriptlets:|error|warning"
    result "rebuild" "${PIPESTATUS[0]}"
  else
    echo "Rust not installed: testing the existing outputs"
  fi
fi

step "WebKit checks (compiler, test page, real sites)"
if command -v xcrun >/dev/null; then
  xcrun swift scripts/webkit-check.swift "$PWD" $OFFLINE
  result "WebKit checks" $?
else
  echo "Xcode command-line tools missing: skipped"
  FAILED+=("WebKit checks (no Xcode)")
fi

step "Compile the apps (macOS, and iOS if its SDK is installed)"
if command -v xcodebuild >/dev/null && xcodebuild -version >/dev/null 2>&1; then
  python3 scripts/generate-xcodeproj.py >/dev/null
  CW="$(mktemp -d /tmp/"$APP_SLUG"-test.XXXXXX)"
  xcodebuild -project "$PROJECT" -target "$APP_SLUG" -configuration Debug \
    SYMROOT="$CW/p" OBJROOT="$CW/o" CODE_SIGN_IDENTITY="-" CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM="" build >"$CW/mac.log" 2>&1
  rc=$?; [ $rc -ne 0 ] && grep -E "error:" "$CW/mac.log" | sort -u | head -10; result "macOS app compiles" $rc
  if xcodebuild -showsdks 2>/dev/null | grep -q iphonesimulator; then
    xcodebuild -project "$PROJECT" -target "$APP_SLUG iOS" -sdk iphonesimulator -configuration Debug \
      SYMROOT="$CW/p" OBJROOT="$CW/o" CODE_SIGN_IDENTITY="-" CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM="" build >"$CW/ios.log" 2>&1
    rc=$?; [ $rc -ne 0 ] && grep -E "error:" "$CW/ios.log" | sort -u | head -10; result "iOS app compiles" $rc
  else
    echo "iOS SDK not installed (Xcode → Settings → Components): iOS compile skipped"
  fi
  rm -rf "$CW"
else
  echo "Xcode missing: skipped"
fi

step "JavaScript behaviour tests"
if command -v node >/dev/null; then
  NODE_DIR=".cache/node"
  if [ ! -d "$NODE_DIR/node_modules/jsdom" ]; then
    echo "Installing jsdom for the tests (once)…"
    npm install --silent --no-audit --no-fund --prefix "$NODE_DIR" jsdom@24 >/dev/null 2>&1 || echo "npm install failed"
  fi
  export NODE_PATH="$PWD/$NODE_DIR/node_modules"
  node scripts/test-extension.js WebExtension/Resources 2>&1 | tail -3; result "extension tests" "${PIPESTATUS[0]}"
  node scripts/sweep-scriptlets.js WebExtension/Resources/generated 2>&1 | tail -3; result "scriptlet sweep" "${PIPESTATUS[0]}"
  node scripts/test-features.js WebExtension/Resources 2>&1 | grep -v '^\s*at ' | tail -12; result "feature tests" "${PIPESTATUS[0]}"
else
  echo "Node.js not installed: skipped (brew install node, to run them too)"
fi

echo
if [ ${#FAILED[@]} -eq 0 ]; then
  echo "ALL CHECKS PASSED"
  exit 0
fi
echo "FAILED: ${FAILED[*]}"
exit 1
