#!/usr/bin/env bash
# Check the TypeScript SDK's copy of the canonical engine proto.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CANON="$ROOT/crates/proto/proto/akidb.proto"
SDK="$ROOT/sdks/typescript/proto/akidb.proto"

diff -u "$CANON" "$SDK" || {
  echo "Proto drift detected. Copy $CANON to $SDK." >&2
  exit 1
}
echo "OK    $SDK"
