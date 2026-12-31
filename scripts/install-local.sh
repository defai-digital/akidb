#!/usr/bin/env bash
# Docker-free local install/build for AX DB (GAP-024).
# Builds the AX DB CLI and installs all three command names to PREFIX/bin (default: ~/.local/bin).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PREFIX="${PREFIX:-$HOME/.local}"
BIN_DIR="$PREFIX/bin"

echo "=== AX DB local install ==="
echo "Project: $PROJECT_ROOT"
echo "Install: $BIN_DIR/ax-db"

cd "$PROJECT_ROOT"
cargo build -p ax-db-cli --release
mkdir -p "$BIN_DIR"
for command in ax-db ax-db-r akidb; do
  install -m 755 "$PROJECT_ROOT/target/release/$command" "$BIN_DIR/$command"
done

echo "Installed ax-db, ax-db-r and akidb in $BIN_DIR"
echo "Ensure $BIN_DIR is on PATH, then:"
echo "  ax-db server --standalone --config config/default.toml"
echo "Or use: $SCRIPT_DIR/akidb-start.sh"
