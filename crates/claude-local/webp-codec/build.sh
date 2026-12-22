#!/bin/sh
set -eu
cd "$(dirname "$0")"
export CARGO_TARGET_DIR="$PWD/target"
# Limit each instance to 256 MiB and avoid embedding local paths.
sep=$(printf '\037')
export CARGO_ENCODED_RUSTFLAGS="-C${sep}link-arg=--max-memory=268435456${sep}--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo${sep}--remap-path-prefix=$PWD=/webp-codec"
cargo build --locked --release --target wasm32-unknown-unknown
install -m 644 target/wasm32-unknown-unknown/release/webp_codec.wasm ../runtime/webp-codec.wasm
