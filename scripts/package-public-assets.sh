#!/usr/bin/env bash
# Include only tracked public operator assets, never ignored local design data.
set -euo pipefail

staging_dir="${1:?usage: package-public-assets.sh STAGING_DIRECTORY}"
while IFS= read -r -d '' path; do
  if [[ ! -f "$path" || -L "$path" ]]; then
    echo "public package asset must be a regular file: $path" >&2
    exit 1
  fi
  install -d "$staging_dir/$(dirname "$path")"
  case "$path" in
    products/akidb-a/bin/akidb-a.mjs) install -m 0755 "$path" "$staging_dir/$path" ;;
    *) install -m 0644 "$path" "$staging_dir/$path" ;;
  esac
done < <(git ls-files -z -- docs config contracts/fixtures/adoption CONTRIBUTING.md scripts/qa_adoption.py \
  products/akidb-r/README.md products/akidb-a products/akidb-s vendor/turso)

for required in vendor/turso/Cargo.toml vendor/turso/core/lib.rs vendor/turso/LICENSE.md docs/development/quickstart.md docs/development/fabric-integration.md \
  contracts/fixtures/adoption/documents/runbook.md CONTRIBUTING.md scripts/qa_adoption.py \
  products/akidb-r/README.md products/akidb-a/index.mjs products/akidb-a/index.d.mts products/akidb-a/package.json \
  products/akidb-a/src/contract.mjs products/akidb-a/src/run-query.mjs products/akidb-a/src/runs.mjs \
  products/akidb-a/LICENSE products/akidb-a/bin/akidb-a.mjs products/akidb-a/src/local.mjs \
  products/akidb-a/src/catalog.mjs products/akidb-a/src/catalog-query.mjs products/akidb-a/src/analysis.mjs \
  products/akidb-a/src/runtime.mjs products/akidb-a/src/execution.mjs products/akidb-a/src/evidence.mjs \
  products/akidb-a/src/statistics.mjs products/akidb-a/src/series.mjs \
  products/akidb-a/src/refresh.mjs products/akidb-a/src/refresh-store.mjs \
  products/akidb-a/catalog.d.mts products/akidb-a/runtime.d.mts products/akidb-a/statistics.d.mts \
  products/akidb-a/refresh.d.mts products/akidb-a/evidence.d.mts products/akidb-a/scripts/verify-package.mjs \
  products/akidb-a/package-lock.json products/akidb-a/examples/agent-runs.mjs products/akidb-a/examples/orders.mjs \
  products/akidb-a/examples/chart-demo.mjs products/akidb-a/examples/chart-query.mjs \
  products/akidb-a/examples/README.md products/akidb-a/test/chart-query.test.mjs \
  products/akidb-a/test/ax-bi-charts.test.mjs products/akidb-a/test/support/decimal-reference.py \
  products/akidb-a/scripts/qualify-soak.mjs products/akidb-a/scripts/qualification-manifest.mjs \
  products/akidb-a/scripts/native-engine.mjs products/akidb-a/scripts/native-pins.json products/akidb-a/scripts/native-pins.py \
  products/akidb-a/scripts/release-durations.mjs \
  products/akidb-a/bench/soak.mjs products/akidb-a/bench/soak-analysis.mjs \
  products/akidb-a/src/rollup-advisor.mjs products/akidb-a/examples/chart-shadow.mjs \
  products/akidb-a/examples/platform.mjs products/akidb-a/examples/platform-freshness.mjs \
  products/akidb-s/examples/analytics_snapshot.rs \
  products/akidb-s/Cargo.toml products/akidb-s/Cargo.lock products/akidb-s/src/lib.rs \
  products/akidb-s/GA.md products/akidb-s/MACOS.md products/akidb-s/WINDOWS.md \
  products/akidb-s/scripts/qualification.py products/akidb-s/scripts/qualify-macos.py \
  products/akidb-s/examples/restore.rs products/akidb-s/examples/soak.rs \
  products/akidb-s/scripts/qualify-soak.py products/akidb-s/scripts/qualify-upgrade.py \
  products/akidb-s/scripts/qualify-windows.py; do
  [[ -f "$staging_dir/$required" ]] || { echo "missing public asset: $required" >&2; exit 1; }
done
