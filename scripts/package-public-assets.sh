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
    products/ax-db-a/bin/ax-db-a.mjs) install -m 0755 "$path" "$staging_dir/$path" ;;
    *) install -m 0644 "$path" "$staging_dir/$path" ;;
  esac
done < <(git ls-files -z -- .cargo/config.toml docs config contracts/fixtures/adoption CONTRIBUTING.md scripts/qa_adoption.py \
  products/ax-db-r/README.md products/ax-db-a products/ax-db-s vendor/turso)

for required in .cargo/config.toml vendor/turso/Cargo.toml vendor/turso/core/lib.rs vendor/turso/LICENSE.md docs/development/quickstart.md docs/development/fabric-integration.md \
  contracts/fixtures/adoption/documents/runbook.md CONTRIBUTING.md scripts/qa_adoption.py \
  products/ax-db-r/README.md products/ax-db-a/index.mjs products/ax-db-a/index.d.mts products/ax-db-a/package.json \
  products/ax-db-a/src/contract.mjs products/ax-db-a/src/run-query.mjs products/ax-db-a/src/runs.mjs \
  products/ax-db-a/LICENSE products/ax-db-a/bin/ax-db-a.mjs products/ax-db-a/src/local.mjs \
  products/ax-db-a/src/catalog.mjs products/ax-db-a/src/catalog-query.mjs products/ax-db-a/src/analysis.mjs \
  products/ax-db-a/src/runtime.mjs products/ax-db-a/src/execution.mjs products/ax-db-a/src/evidence.mjs \
  products/ax-db-a/src/statistics.mjs products/ax-db-a/src/series.mjs \
  products/ax-db-a/src/refresh.mjs products/ax-db-a/src/refresh-store.mjs \
  products/ax-db-a/catalog.d.mts products/ax-db-a/runtime.d.mts products/ax-db-a/statistics.d.mts \
  products/ax-db-a/refresh.d.mts products/ax-db-a/evidence.d.mts products/ax-db-a/scripts/verify-package.mjs \
  products/ax-db-a/package-lock.json products/ax-db-a/examples/agent-runs.mjs products/ax-db-a/examples/orders.mjs \
  products/ax-db-a/examples/chart-demo.mjs products/ax-db-a/examples/chart-query.mjs \
  products/ax-db-a/examples/README.md products/ax-db-a/test/chart-query.test.mjs \
  products/ax-db-a/test/chart-shadow.test.mjs products/ax-db-a/test/support/decimal-reference.py \
  products/ax-db-a/scripts/qualify-soak.mjs products/ax-db-a/scripts/qualification-manifest.mjs \
  products/ax-db-a/scripts/native-engine.mjs products/ax-db-a/scripts/native-pins.json products/ax-db-a/scripts/native-pins.py \
  products/ax-db-a/scripts/release-durations.mjs products/ax-db-a/scripts/soak-duration.mjs \
  products/ax-db-a/bench/soak.mjs products/ax-db-a/bench/soak-analysis.mjs \
  products/ax-db-a/src/rollup-advisor.mjs products/ax-db-a/examples/chart-shadow.mjs \
  products/ax-db-a/examples/platform.mjs products/ax-db-a/examples/platform-freshness.mjs \
  products/ax-db-s/examples/analytics_snapshot.rs \
  products/ax-db-s/Cargo.toml products/ax-db-s/Cargo.lock products/ax-db-s/src/lib.rs \
  products/ax-db-s/GA.md products/ax-db-s/MACOS.md products/ax-db-s/WINDOWS.md \
  products/ax-db-s/scripts/qualification.py products/ax-db-s/scripts/qualify-macos.py \
  products/ax-db-s/examples/restore.rs products/ax-db-s/examples/soak.rs \
  products/ax-db-s/scripts/qualify-soak.py products/ax-db-s/scripts/qualify-upgrade.py \
  products/ax-db-s/scripts/qualify-windows.py; do
  [[ -f "$staging_dir/$required" ]] || { echo "missing public asset: $required" >&2; exit 1; }
done
