# Installing AkiDB releases

The release workflow builds, tests, and attests the AkiDB-R archives for
macOS 26 Apple Silicon and Ubuntu 24.04+ AMD64. See [platform support](SUPPORT.md)
for deployment options. The v2.3.0 archives also contain the
[AkiDB-A package](../../products/akidb-a/README.md) and
[AkiDB-S 0.3.0 Public Beta](../../products/akidb-s/README.md) under `products/`.
Choose just the component you need. The installer sets up the AkiDB-R
command. Applications add AkiDB-S and AkiDB-A separately.

## AkiDB-S for Rust

To evaluate 1.0.0 under qualification, use the [Rust source in this checkout](../../products/akidb-s/README.md#install-and-run)
as a path dependency. Run `cargo test --locked --manifest-path products/akidb-s/Cargo.toml`
at the repository root. Review the [platform evidence](../../products/akidb-s/GA.md#platform-evidence)
and [pre-upgrade backup procedure](../../products/akidb-s/README.md#upgrading-from-030)
before opening an existing file.

### Published 0.3.0 beta

The v2.2.0 tag failed a macOS checkpoint recovery
test before publication. If you built that tag from source, keep the
database and its journals together and follow the
[recovery guidance](../../products/akidb-s/README.md#interrupted-checkpoints).

For embedded SQL alone, use the [standalone source package](https://github.com/defai-digital/akidb/releases/download/v2.3.0/akidb-s-0.3.0-source.tar.gz).
Extract it and follow the [0.3.0 Cargo examples](https://github.com/defai-digital/akidb/blob/v2.3.0/products/akidb-s/README.md#install-and-run)
from `akidb-s-0.3.0/`. The [Windows build guide](../../products/akidb-s/WINDOWS.md)
covers MSVC prerequisites and both feature sets.

Back up the database directory with all writers stopped. Before upgrading
from 0.2.1, adapt your application to the [managed connection API](../../products/akidb-s/README.md#upgrading-from-021).
The database formats are unchanged.

To test without a Rust toolchain, choose a [diagnostic ZIP](../../products/akidb-s/README.md#platform-coverage).
Each ZIP includes the native utility, a JSON report, checksums and `RUN.md`.
The install script below installs the AkiDB-R CLI on macOS or Linux.

Download the matching `.sha256` file from [v2.3.0](https://github.com/defai-digital/akidb/releases/tag/v2.3.0).
In a fresh download directory, run `shasum -a 256 -c *.sha256` on macOS
or `sha256sum -c *.sha256` on Linux. In Windows PowerShell, check the ZIP
before extraction.

```powershell
$file = 'akidb-s-0.3.0-windows-x64.zip'
$expected = (Get-Content -LiteralPath "$file.sha256" -Raw).Split(' ')[0]
if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $expected) {
    throw 'AkiDB-S checksum mismatch'
}
Expand-Archive -LiteralPath $file -DestinationPath akidb-s-diagnostics
```

## AkiDB-A for Node.js

From your Node.js project, install the local package from an extracted
platform archive or checkout.

```sh
npm install /path/to/akidb/products/akidb-a
```

Both native v2.3.0 archives contain the installable AkiDB-A 0.1.0
directory. That release has no standalone AkiDB-A tarball. Its only
export, `compileCountRollup`, generates SQL. Run it through the
application's DuckDB connection with authorized bindings. See the
[count example](../../products/akidb-a/README.md#usage).

To evaluate **1.0.0-rc.2**, use Node.js 24 or later and
[download a tested starter](../development/akidb-a-charts.md#download-a-tested-starter)
or [build the standalone package](../../products/akidb-a/README.md#installation).
Both paths supply an installable `.tgz`, a checksum and an example project.
Applications with their own read executor can install the SDK alone.
For the [local CLI](../development/akidb-a-catalog.md), install the pinned
`@duckdb/node-api@2.0.0-r.1` peer. Use only trusted, local snapshots.

## Install script

```bash
curl -fsSL https://raw.githubusercontent.com/defai-digital/akidb/main/scripts/install.sh | sh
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
| `AKIDB_VERSION` | Release tag, for example `v2.3.0` (default: latest) |
| `AKIDB_INSTALL_DIR` | Install prefix (default: `~/.akidb`) |
| `AKIDB_REPO` | GitHub `owner/name` (default: `defai-digital/akidb`) |
| `AKIDB_API_URL` | Release API base, for mirrors and tests |

For an air-gapped host, download the archive and `.sha256` on another machine,
verify with `shasum -a 256 -c`, copy both over, and extract with
`tar -xzf`. The archive's `bin/akidb` is the only binary most users need; the
server, MCP server, and CLI are subcommands of it.

## Homebrew formula

`scripts/render-homebrew-formula.sh` prints a formula for a published release,
with both archive URLs and their published SHA-256 values:

```bash
scripts/render-homebrew-formula.sh v2.3.0 > Formula/akidb.rb
```

Run it after the release workflow finishes, then commit the result to the
Homebrew tap repository. A formula is only as available as that tap; until the
tap is updated, `brew install` will not find the new release.

## Tests

`scripts/tests/test_install.sh` exercises both scripts offline against a fake
release served from `file://` URLs, including checksum-mismatch and
unknown-version refusals. CI runs it together with ShellCheck.
