#!/bin/bash
# Downloads the latest filter lists + uBlock Origin scriptlets and compiles everything with
# adblock-rust: Safari content-blocker rules, scriptlet bundles, advanced cosmetic filters and
# network rules. Needs Rust (https://rustup.rs). Afterwards run ./build.sh to reinstall.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:$PATH"
command -v cargo >/dev/null || {
  echo "Rust is needed to compile the filter lists. Install it with:"
  echo "  curl https://sh.rustup.rs -sSf | sh"
  echo "then open a new Terminal window and run this again."; exit 1; }
bash scripts/download-lists.sh .cache/lists
echo "Building the compiler (first run takes a minute)…"
cargo build --quiet --release --manifest-path converter/Cargo.toml
converter/target/release/abcompile lists.conf .cache/lists .
[[ "${1:-}" == "--no-hint" ]] || { echo; echo "Done. Now run ./build.sh to rebuild and reinstall the app."; }
