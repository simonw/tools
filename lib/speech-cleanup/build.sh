#!/bin/bash
# Build re-use.wasm, the CPU engine for speech-cleanup.html, from re-use-wasm/
# Requires: rustup toolchain install 1.94.1 --profile minimal --target wasm32-unknown-unknown
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BUILD_DIR="$(mktemp -d)"
trap 'rm -rf "$BUILD_DIR"' EXIT

# Remap paths so the binary does not include this machine's directory names.
# Flags are separated by \x1f because paths can contain spaces.
flags=(
  "-Ctarget-feature=+simd128,+relaxed-simd"
  "-Clink-arg=--max-memory=4294967296"
  "--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo"
  "--remap-path-prefix=${RUSTUP_HOME:-$HOME/.rustup}=/rustup"
  "--remap-path-prefix=$SCRIPT_DIR=/src"
)
CARGO_ENCODED_RUSTFLAGS="$(IFS=$'\x1f'; echo "${flags[*]}")"
export CARGO_ENCODED_RUSTFLAGS

cargo +1.94.1 build --locked --release --lib \
  --manifest-path "$SCRIPT_DIR/re-use-wasm/Cargo.toml" \
  --target wasm32-unknown-unknown --target-dir "$BUILD_DIR"

cp "$BUILD_DIR/wasm32-unknown-unknown/release/reuse_wasm.wasm" "$SCRIPT_DIR/re-use.wasm"
ls -l "$SCRIPT_DIR/re-use.wasm"
