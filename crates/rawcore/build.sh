#!/usr/bin/env bash
# Build the rawcore WASM module and generate the JS bindings into web/src/wasm.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

cargo build --release --target wasm32-unknown-unknown -p rawcore

wasm-bindgen --target web \
  --out-dir "$ROOT/web/src/wasm" \
  --out-name rawcore \
  "$ROOT/target/wasm32-unknown-unknown/release/rawcore.wasm"

echo "rawcore: wasm bindings written to web/src/wasm/"
