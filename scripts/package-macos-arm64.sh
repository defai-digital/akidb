#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" || "$(uname -m)" != "arm64" ]]; then
  echo "package-macos-arm64.sh must run on macOS Apple Silicon" >&2
  exit 1
fi

if ! test "$(sw_vers -productVersion | cut -d. -f1)" -ge 27; then
  echo "AX DB requires macOS 27 or later" >&2
  exit 1
fi

release_id="${1:-$(git rev-parse HEAD)}"
output_dir="${2:-dist}"
build_jobs="${AKIDB_BUILD_JOBS:-2}"

if [[ ! "$release_id" =~ ^[A-Za-z0-9._-]{7,64}$ ]]; then
  echo "release id must be 7-64 characters from A-Z, a-z, 0-9, dot, underscore, or dash" >&2
  exit 1
fi
if [[ ! "$build_jobs" =~ ^[1-9][0-9]*$ ]]; then
  echo "AKIDB_BUILD_JOBS must be a positive integer" >&2
  exit 1
fi

export AKIDB_GIT_COMMIT="${AKIDB_GIT_COMMIT:-$(git rev-parse HEAD)}"
# A newer local Xcode/SDK must not silently raise the supported OS floor.
export MACOSX_DEPLOYMENT_TARGET=27.0

mkdir -p "$output_dir"
output_dir="$(cd "$output_dir" && pwd)"
staging_dir="$(mktemp -d "${TMPDIR:-/tmp}/akidb-package.XXXXXXXX")"
trap 'rm -rf "$staging_dir"' EXIT
chmod 0755 "$staging_dir"

if [[ "${AKIDB_SKIP_BUILD:-0}" != "1" ]]; then
  cargo build --locked --release \
    --jobs "$build_jobs" \
    -p ax-db-server \
    -p ax-db-coordinator \
    -p ax-db-cli \
    -p ax-db-benchmark
fi

install -d "$staging_dir/bin"
for binary in \
  ax-db \
  ax-db-r \
  ax-db-server \
  ax-db-coordinator \
  ax-db-bench \
  ax-db-ann-bench \
  ax-db-graph-bench \
  ax-db-recovery-probe \
  ax-db-memory-bench
do
  minimum_os="$(otool -l "target/release/$binary" | awk '$1 == "minos" && !seen++ { print $2 }')"
  if [[ "$minimum_os" != "27.0" ]]; then
    echo "$binary must target macOS 27.0, found '${minimum_os:-unknown}'; rebuild without AKIDB_SKIP_BUILD" >&2
    exit 1
  fi
  install -m 0755 "target/release/$binary" "$staging_dir/bin/$binary"
done
# Existing cluster deployments use the legacy server and benchmark paths.
ln -s ax-db "$staging_dir/bin/akidb"
for binary in server coordinator bench ann-bench graph-bench recovery-probe memory-bench; do
  ln -s "ax-db-$binary" "$staging_dir/bin/akidb-$binary"
done
install -m 0644 LICENSE "$staging_dir/LICENSE"
install -m 0644 README.md "$staging_dir/README.md"
bash scripts/package-public-assets.sh "$staging_dir"

cargo_version="$(
  awk '
    $0 == "[workspace.package]" {
      in_workspace_package = 1
      next
    }
    /^\[/ {
      in_workspace_package = 0
    }
    in_workspace_package && $1 == "version" {
      gsub(/"/, "", $3)
      print $3
      exit
    }
  ' Cargo.toml
)"
if [[ -z "$cargo_version" ]]; then
  echo "workspace package version is missing from Cargo.toml" >&2
  exit 1
fi

source_epoch="${SOURCE_DATE_EPOCH:-$(git show -s --format=%ct HEAD)}"
archive_name="ax-db-macos-arm64-${release_id}.tar.gz"
archive_path="$output_dir/$archive_name"

printf '%s\n' \
  '{' \
  "  \"release_id\": \"$release_id\"," \
  "  \"version\": \"$cargo_version\"," \
  '  "target": "aarch64-apple-darwin",' \
  '  "minimum_macos_version": "27.0",' \
  '  "akidb_server_features": [],' \
  "  \"build_jobs\": $build_jobs," \
  "  \"source_date_epoch\": $source_epoch" \
  '}' >"$staging_dir/manifest.json"

# COPYFILE_DISABLE prevents AppleDouble metadata from entering the archive.
COPYFILE_DISABLE=1 tar -czf "$archive_path" -C "$staging_dir" .
(
  cd "$output_dir"
  shasum -a 256 "$archive_name" >"${archive_name}.sha256"
)

printf 'artifact=%s\n' "$archive_path"
printf 'checksum=%s.sha256\n' "$archive_path"
