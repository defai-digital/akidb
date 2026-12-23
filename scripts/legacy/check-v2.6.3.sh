#!/usr/bin/env bash
# Restore the original Git dependency for a v2.6.3 checkout or source archive.
set -euo pipefail
bundle="$(cd "$(dirname "$0")" && pwd)/akidb-s-v2.6.3.bundle"
product="${1:?usage: check-v2.6.3.sh PATH_TO_OLD_AKIDB_S [CARGO_COMMAND ...]}"
shift
if [[ $# == 0 ]]; then set -- check --locked; fi
base=72eafab83fee6ad5876657c5861b1fc9e5a39ec1
rev=ef77698ad70ff0938a156f874d95458049529bb0
grep -Fq "$rev" "$product/Cargo.lock" || { echo "Expected the v2.6.3 lockfile" >&2; exit 1; }
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
engine="$work/engine.git"
git init --quiet --bare "$engine"
git -C "$engine" fetch --no-tags https://github.com/tursodatabase/turso.git refs/tags/v0.8.4
test "$(git -C "$engine" rev-parse 'FETCH_HEAD^{commit}')" = "$base"
git -C "$engine" bundle verify "$bundle"
git -C "$engine" fetch "$bundle" refs/heads/rebuild-v2.6.3:refs/heads/main
test "$(git -C "$engine" rev-parse refs/heads/main)" = "$rev"
# Restrict the URL substitution to this invocation. Never change global Git settings.
export CARGO_NET_GIT_FETCH_WITH_CLI=true
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="url.file://$engine.insteadOf"
export GIT_CONFIG_VALUE_0="https://github.com/defai-digital/turso"
cd "$product"
cargo "$@"
