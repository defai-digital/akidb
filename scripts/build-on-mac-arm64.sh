#!/bin/bash
# Build and validate AX DB on macOS Apple Silicon (M2 or later).

set -euo pipefail

echo "=== Building AX DB on macOS Apple Silicon ==="

if [ "$(uname -s)" != "Darwin" ]; then
    echo "Error: this script is intended for macOS." >&2
    exit 1
fi

if [ "$(uname -m)" != "arm64" ]; then
    echo "Error: this script requires Apple Silicon arm64 hardware." >&2
    exit 1
fi

if ! test "$(sw_vers -productVersion | cut -d. -f1)" -ge 27; then
    echo "Error: AX DB requires macOS 27 or later." >&2
    exit 1
fi
export MACOSX_DEPLOYMENT_TARGET=27.0

if ! command -v rustc >/dev/null 2>&1; then
    echo "Error: rustc not found. Install Rust with rustup first." >&2
    exit 1
fi

echo "Rust: $(rustc --version)"
echo "Target: $(rustc -vV | awk -F': ' '/host/ {print $2}')"

cargo check --workspace
cargo test --workspace
cargo build --release -p ax-db-cli

echo ""
echo "=== macOS Apple Silicon build complete ==="
echo "Binary: target/release/ax-db"
