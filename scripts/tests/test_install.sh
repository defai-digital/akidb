#!/bin/sh
# Offline test of scripts/install.sh and scripts/render-homebrew-formula.sh
# against a fake release served from file:// URLs.
set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/akidb-install-test.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT INT TERM

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) PLATFORM=macos-arm64 ;;
  Linux-x86_64 | Linux-amd64) PLATFORM=linux-amd64 ;;
  *) echo "skip: unsupported test platform"; exit 0 ;;
esac

mkdir -p "$WORK/api/releases/tags" "$WORK/stage/bin" "$WORK/dl"
printf '#!/bin/sh\necho "akidb 9.9.9"\n' >"$WORK/stage/bin/akidb"
chmod +x "$WORK/stage/bin/akidb"
for p in macos-arm64 linux-amd64; do
  tar -czf "$WORK/dl/akidb-$p-abc1234.tar.gz" -C "$WORK/stage" .
  (cd "$WORK/dl" && {
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum "akidb-$p-abc1234.tar.gz"
    else
      shasum -a 256 "akidb-$p-abc1234.tar.gz"
    fi
  } >"akidb-$p-abc1234.tar.gz.sha256")
done
cat >"$WORK/api/releases/tags/v9.9.9" <<JSON
{
  "tag_name": "v9.9.9",
  "assets": [
    {"browser_download_url": "file://$WORK/dl/akidb-linux-amd64-abc1234.tar.gz"},
    {"browser_download_url": "file://$WORK/dl/akidb-linux-amd64-abc1234.tar.gz.sha256"},
    {"browser_download_url": "file://$WORK/dl/akidb-macos-arm64-abc1234.tar.gz"},
    {"browser_download_url": "file://$WORK/dl/akidb-macos-arm64-abc1234.tar.gz.sha256"}
  ]
}
JSON
cp "$WORK/api/releases/tags/v9.9.9" "$WORK/api/releases/latest"

export AKIDB_API_URL="file://$WORK/api"
check() { echo "ok - $1"; }
die() { echo "FAIL - $1" >&2; exit 1; }

# Exercise the Mac boundary with the same local release on Linux and macOS.
mkdir "$WORK/mac"
cat > "$WORK/mac/uname" <<'SH'
#!/bin/sh
case "$1" in
  -s) echo Darwin ;;
  -m) echo arm64 ;;
  *) exec /usr/bin/uname "$@" ;;
esac
SH
cat > "$WORK/mac/sw_vers" <<'SH'
#!/bin/sh
echo "$TEST_MACOS"
SH
chmod +x "$WORK/mac/uname" "$WORK/mac/sw_vers"
for mac in 26.9 27.0 28.1; do
  if PATH="$WORK/mac:$PATH" TEST_MACOS="$mac" AKIDB_INSTALL_DIR="$WORK/os-$mac" \
    sh "$ROOT/scripts/install.sh" >"$WORK/os.log" 2>&1; then
    [ "$mac" != 26.9 ] || die "installed on macOS 26"
  else
    [ "$mac" = 26.9 ] || die "unexpected macOS failure for $mac"
    grep -q 'requires macOS 27' "$WORK/os.log" || die "missing macOS requirement"
  fi
done
check "requires macOS 27 or later"

# 1. Latest install links a working binary.
AKIDB_INSTALL_DIR="$WORK/p1" sh "$ROOT/scripts/install.sh" >/dev/null
[ "$("$WORK/p1/bin/akidb" --version)" = "akidb 9.9.9" ] || die "installed binary does not run"
[ -d "$WORK/p1/versions/v9.9.9" ] || die "versioned directory missing"
for command in ax-db ax-db-r; do
  [ "$("$WORK/p1/bin/$command" --version)" = "akidb 9.9.9" ] || die "broken alias $command"
done
check "links AX DB commands even for legacy archives"

# 2. A bare version number resolves to the v-prefixed tag.
AKIDB_VERSION=9.9.9 AKIDB_INSTALL_DIR="$WORK/p2" sh "$ROOT/scripts/install.sh" >/dev/null
[ -x "$WORK/p2/bin/akidb" ] || die "bare version did not install"
check "accepts 9.9.9 as v9.9.9"

# 3. A tampered checksum installs nothing.
echo "deadbeef  x" >"$WORK/dl/akidb-$PLATFORM-abc1234.tar.gz.sha256"
if AKIDB_INSTALL_DIR="$WORK/p3" sh "$ROOT/scripts/install.sh" >/dev/null 2>&1; then
  die "a checksum mismatch was accepted"
fi
[ ! -e "$WORK/p3/versions/v9.9.9" ] || die "mismatch left files behind"
check "refuses a checksum mismatch"

# 4. An unknown version fails cleanly.
if AKIDB_VERSION=v0.0.1 AKIDB_INSTALL_DIR="$WORK/p4" sh "$ROOT/scripts/install.sh" >/dev/null 2>&1; then
  die "an unknown version was accepted"
fi
check "refuses an unknown version"

# 5. Reinstalling switches the fallback links to the native commands.
for command in ax-db ax-db-r; do
  printf '#!/bin/sh\necho "%s 9.9.9"\n' "$command" >"$WORK/stage/bin/$command"
  chmod +x "$WORK/stage/bin/$command"
done
tar -czf "$WORK/dl/akidb-$PLATFORM-abc1234.tar.gz" -C "$WORK/stage" .
(cd "$WORK/dl" && {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "akidb-$PLATFORM-abc1234.tar.gz"
  else
    shasum -a 256 "akidb-$PLATFORM-abc1234.tar.gz"
  fi
} >"akidb-$PLATFORM-abc1234.tar.gz.sha256")
AKIDB_INSTALL_DIR="$WORK/p1" sh "$ROOT/scripts/install.sh" >/dev/null
[ "$("$WORK/p1/bin/akidb" --version)" = "akidb 9.9.9" ] || die "reinstall broke the binary"
for command in ax-db ax-db-r; do
  [ "$("$WORK/p1/bin/$command" --version)" = "$command 9.9.9" ] || die "wrong binary for $command"
done
check "reinstalling uses the native AX DB commands"

# 6. The Homebrew formula pins both archives and is valid Ruby.
sh "$ROOT/scripts/render-homebrew-formula.sh" v9.9.9 >"$WORK/ax-db.rb"
grep -q 'version "9.9.9"' "$WORK/ax-db.rb" || die "formula version missing"
grep -q "depends_on macos: :golden_gate" "$WORK/ax-db.rb" || die "formula minimum macOS missing"
[ "$(grep -c 'sha256 "[0-9a-f]\{64\}"' "$WORK/ax-db.rb")" = 2 ] || die "formula must pin two checksums"
if command -v ruby >/dev/null 2>&1; then
  ruby -c "$WORK/ax-db.rb" >/dev/null || die "formula is not valid Ruby"
fi
if sh "$ROOT/scripts/render-homebrew-formula.sh" 9.9.9 >/dev/null 2>&1; then
  die "an untagged version was accepted"
fi
check "renders a pinned, valid Homebrew formula"
# 7. Prefer the canonical artifact even when the release contains both names.
rm "$WORK/stage/bin/akidb"
for p in macos-arm64 linux-amd64; do
  tar -czf "$WORK/dl/ax-db-$p-abc1234.tar.gz" -C "$WORK/stage" .
  (cd "$WORK/dl" && {
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum "ax-db-$p-abc1234.tar.gz"
    else
      shasum -a 256 "ax-db-$p-abc1234.tar.gz"
    fi
  } >"ax-db-$p-abc1234.tar.gz.sha256")
done
for json in "$WORK/api/releases/latest" "$WORK/api/releases/tags/v9.9.9"; do
  sed '/"assets": \[/a\
    {"browser_download_url": "file://AXDB_FIXTURE_ROOT/dl/ax-db-macos-arm64-abc1234.tar.gz"},\
    {"browser_download_url": "file://AXDB_FIXTURE_ROOT/dl/ax-db-linux-amd64-abc1234.tar.gz"},
  ' "$json" | sed "s|AXDB_FIXTURE_ROOT|$WORK|g" >"$json.new"
  mv "$json.new" "$json"
done
AKIDB_INSTALL_DIR="$WORK/p5" sh "$ROOT/scripts/install.sh" >/dev/null
[ "$(readlink "$WORK/p5/bin/akidb")" = "../versions/v9.9.9/bin/ax-db" ] || die "legacy command does not link to canonical binary"
[ "$("$WORK/p5/bin/ax-db-r" --version)" = "ax-db-r 9.9.9" ] || die "canonical retrieval alias failed"
sh "$ROOT/scripts/render-homebrew-formula.sh" v9.9.9 >"$WORK/ax-db.rb"
[ "$(grep -c '/ax-db-.*tar.gz"' "$WORK/ax-db.rb")" = 2 ] || die "formula did not choose AX DB archives"
grep -q '^class AxDb < Formula$' "$WORK/ax-db.rb" || die "formula class does not match ax-db"
check "prefers AX DB archives and can install without legacy binaries"
echo "all install script checks passed"
