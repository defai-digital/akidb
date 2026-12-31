# Installing AX DB releases

The release workflow builds, tests, and attests the AX DB-R archives for
macOS 26 Apple Silicon and Ubuntu 24.04+ AMD64. See [platform support](SUPPORT.md)
for deployment options. The v2.6.3 archives also contain the
[AX DB-A package](../../products/akidb-a/README.md) and
[AX DB-S 1.2.1 Rust source](../../products/akidb-s/README.md) under `products/`.
Choose just the component you need. The installer sets up the AX DB-R
command. Applications add AX DB-S and AX DB-A separately.

## AX DB commands

The installer on the main branch links `ax-db`, `ax-db-r` and `akidb` to
the selected retrieval release. With an older archive, all three commands
run the original binary and may print its original name.

To try each command from the repository root with current source:

```sh
cargo run --locked -p ax-db-cli --bin ax-db -- --help
cargo run --locked -p ax-db-cli --bin ax-db-r -- --help
cargo run --locked --manifest-path products/akidb-s/Cargo.toml --features interfaces --bin ax-db-s -- --help
npm --prefix products/akidb-a ci --ignore-scripts
client=$(mktemp -d)
npm install --ignore-scripts --prefix "$client" "$PWD/products/akidb-a"
"$client/node_modules/.bin/ax-db-a" --help
```

The analytics package provides both `ax-db-a` and `akidb-a`. The SQL
`interfaces` feature builds both `ax-db-s` and `akidb-s`. The package
names and source paths stay unchanged so existing dependencies resolve.

## AX DB-R container images

The Docker Build workflow publishes Linux AMD64 images to
[GitHub Packages](https://github.com/orgs/defai-digital/packages?repo_name=ax-db).
Replace the image path in your deployment and any registry allowlists.
All paths in the table are relative to `ghcr.io/defai-digital/`.

| Previous paths | New path |
| --- | --- |
| `akidb/akidb-server`, `ax-db/akidb-server` | `ax-db-server` |
| `akidb/akidb-coordinator`, `ax-db/akidb-coordinator` | `ax-db-coordinator` |

The four previous packages have been removed. Old tags and digest pins
cannot be pulled from those paths. Verify both new images before redeploying.

```sh
docker pull --platform linux/amd64 ghcr.io/defai-digital/ax-db-server:main
docker pull --platform linux/amd64 ghcr.io/defai-digital/ax-db-coordinator:main
```

`main` and `latest` move with successful builds. For a matched pair, select
the same short commit tag from both new packages. The first pair is
[`92138e4`](https://github.com/defai-digital/ax-db/commit/92138e4b0ee3ed5c9c1bfdb32b64a7536db3c24c).
For immutable deployments, pin each new image by its own digest. If you
need an older build for rollback, archive your local copy before upgrading.
Keep existing volumes, ports, service names and `AKIDB_*` settings.
See the [Compose example](../../deploy/README.md#use-published-ax-db-r-images).

## AX DB-S for Rust

Use the [1.2.1 Rust source in this checkout](../../products/akidb-s/README.md#install-and-run)
as a path dependency. Run `cargo test --locked --manifest-path products/akidb-s/Cargo.toml`
at the repository root. Review the [platform evidence](../../products/akidb-s/GA.md#platform-evidence)
and [pre-upgrade backup procedure](../../products/akidb-s/README.md#upgrading-from-030)
before opening an existing file.

### Standalone source and diagnostics

The v2.2.0 tag failed a macOS checkpoint recovery
test before publication. If you built that tag from source, keep the
database and its journals together and follow the
[recovery guidance](../../products/akidb-s/README.md#interrupted-checkpoints).

For embedded SQL alone, download the [standalone source package](https://github.com/defai-digital/ax-db/releases/download/v2.6.3/akidb-s-1.2.1-source.tar.gz).
Verify the checksum, extract it and follow the [1.2.1 Cargo examples](https://github.com/defai-digital/ax-db/blob/v2.6.3/products/akidb-s/README.md#install-and-run)
from `akidb-s-1.2.1/`. The [Windows build guide](../../products/akidb-s/WINDOWS.md)
covers MSVC prerequisites and both feature sets.

Back up the database directory with all writers stopped. Before upgrading
from 0.2.1, adapt your application to the [managed connection API](../../products/akidb-s/README.md#upgrading-from-021).
The database formats are unchanged.

To test without a Rust toolchain, choose a [diagnostic ZIP](../../products/akidb-s/README.md#platform-coverage).
Each ZIP includes the native utility, a JSON report, checksums and `RUN.md`.
The install script below installs the AX DB-R CLI on macOS or Linux.

Download the matching `.sha256` file from [v2.6.3](https://github.com/defai-digital/ax-db/releases/tag/v2.6.3).
In a fresh download directory, run `shasum -a 256 -c *.sha256` on macOS
or `sha256sum -c *.sha256` on Linux. In Windows PowerShell, check the ZIP
before extraction.

```powershell
$file = 'akidb-s-1.2.1-windows-x64.zip'
$expected = (Get-Content -LiteralPath "$file.sha256" -Raw).Split(' ')[0]
if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $expected) {
    throw 'AX DB-S checksum mismatch'
}
Expand-Archive -LiteralPath $file -DestinationPath akidb-s-diagnostics
```

## AX DB-A for Node.js

Use Node.js 24 or later. For a working example, [download and verify
the chart starter](../development/akidb-a-charts.md#download-a-tested-starter).
To add the SDK to an existing application, download the
[1.1.0-rc.4 tarball](https://github.com/defai-digital/ax-db/releases/download/v2.6.3/akidb-a-1.1.0-rc.4.tgz)
and [matching checksum](https://github.com/defai-digital/ax-db/releases/download/v2.6.3/akidb-a-1.1.0-rc.4.tgz.sha256).
After verifying the file, run the following command in your application.

```sh
npm install --ignore-scripts /path/to/akidb-a-1.1.0-rc.4.tgz
```

Applications with their own read executor can install the SDK alone.
For the [local CLI](../development/akidb-a-catalog.md), install the pinned
peer with `npm install --save-exact --include=optional @duckdb/node-api@2.0.0-r.1`.
Use only trusted, local snapshots. Review the [candidate qualification
record](../quality/akidb-a-1.1-rc.md) before integrating.

## Install script

```bash
curl -fsSL https://raw.githubusercontent.com/defai-digital/ax-db/main/scripts/install.sh | sh
```

`scripts/install.sh` looks up the release through the GitHub API, downloads the
archive for the current platform and its `.sha256`, refuses a mismatch, rejects
archives with absolute or parent-relative paths, checks that the binary runs,
and then moves it into `$AKIDB_INSTALL_DIR/versions/<tag>` (default
`~/.akidb/versions/<tag>`). `bin/akidb` is a symlink to the active version, so
re-running the script upgrades and keeping older versions allows rollback by
re-pointing the link.

| Variable | Meaning |
| --- | --- |
| `AKIDB_VERSION` | Release tag, for example `v2.6.3` (default: latest) |
| `AKIDB_INSTALL_DIR` | Install prefix (default: `~/.akidb`) |
| `AKIDB_REPO` | GitHub `owner/name` (default: `defai-digital/ax-db`) |
| `AKIDB_API_URL` | Release API base, for mirrors and tests |

For an air-gapped host, download the archive and `.sha256` on another machine,
verify with `shasum -a 256 -c`, copy both over, and extract with
`tar -xzf`. The archive's `bin/akidb` is the only binary most users need; the
server, MCP server, and CLI are subcommands of it.

## Homebrew formula

`scripts/render-homebrew-formula.sh` prints a formula for a published release,
with both archive URLs and their published SHA-256 values:

```bash
scripts/render-homebrew-formula.sh v2.6.3 > Formula/akidb.rb
```

Run it after the release workflow finishes, then commit the result to the
Homebrew tap repository. A formula is only as available as that tap; until the
tap is updated, `brew install` will not find the new release.

## Tests

`scripts/tests/test_install.sh` exercises both scripts offline against a fake
release served from `file://` URLs, including checksum-mismatch and
unknown-version refusals. CI runs it together with ShellCheck.
