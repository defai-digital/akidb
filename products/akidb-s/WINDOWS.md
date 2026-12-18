# AkiDB-S on Windows x64

## 1.0.0 source

Target Windows x64 with MSVC and a private directory on local NTFS. The
[Windows workflow](https://github.com/defai-digital/akidb/actions/runs/49505935120)
tested [`3ad2e9e`](https://github.com/defai-digital/akidb/commit/3ad2e9ed08c92ea2f53e5317423236ea4593b64d)
on Windows Server 2025 x64 on 2026-12-15. Clippy passed with warnings
denied. The native MSVC builds produced these results.

| Profile | Tests passed | Forced exits | Acknowledged commits recovered | Incomplete journal copies |
| --- | ---: | ---: | ---: | ---: |
| Default, SQLite WAL and Turso MVCC | 132 | 24 | 1,548 | 18 |
| Bundled SQLite only | 33 | 12 | 774 | 9 |

The independent [package job](https://github.com/defai-digital/akidb/actions/runs/49505934134)
also checked the legacy feature, upgrades from 0.3.0 and rollback on both
backends. Its diagnostic results are listed separately in the
[platform record](GA.md#platform-evidence). The 1.0.0 source still needs
a native Windows 11 workstation run on NTFS. The earlier Windows 11
measurements below apply only to their recorded revisions.

### Concurrent first open

A [later SQLite-only package test](https://github.com/defai-digital/akidb/actions/runs/49603011026/job/152751223143)
on `98f10bf` returned `InvalidPath` when eight writers opened a missing
database. A file can appear after the first path lookup reports it
missing. The old resolver returned the initial error even when the second
lookup found the newly created file.

The [resolver](src/windows.rs) now resolves that entry once more and
validates the resulting local path. A dangling link still fails. The unit
test creates the file between lookups. The [integration test](tests/embedded.rs)
races eight writers on each of 16 fresh paths and on a precreated empty
file. The earlier counts above describe their original revision.

## Published 1.0.0 downloads

AkiDB-S 1.0.0 runs in one application process with multiple connections
on local NTFS. Use the [Rust source](https://github.com/defai-digital/akidb/releases/download/v2.4.1/akidb-s-1.0.0-source.tar.gz)
for embedding or the [Windows x64 diagnostics ZIP](https://github.com/defai-digital/akidb/releases/download/v2.4.1/akidb-s-1.0.0-windows-x64.zip)
to check a machine without building Rust. The ZIP contains an unsigned
MSVC executable. Verify its [SHA-256 checksum](https://github.com/defai-digital/akidb/releases/download/v2.4.1/akidb-s-1.0.0-windows-x64.zip.sha256) before extraction.

For the ZIP, put stock `sqlite3.exe` on `PATH` and run the following
commands from the extracted directory in PowerShell.

```powershell
.\qualification.exe sqlite probe
.\qualification.exe turso probe
```

The SQLite probe opens the database with the stock CLI. The Turso probe
expects that CLI to reject a native MVCC file and read the SQLite export.
See `RUN.md` for the recovery commands. The included `qualification.json`
records five cycles per phase at minimum for both engines in the default build.

### Earlier beta results

The [0.3.0 release job](https://github.com/defai-digital/akidb/actions/runs/49440137426)
used Windows Server 2025 x64. Its packaged executable recovered all 2,580
acknowledged commits in 40 forced exits and checked 30 incomplete journal
copies. Earlier Windows 11 results below identify the builds tested on
that system. The [1.0 upgrade test](README.md#upgrading-from-030)
also checks rollback using the original version and pre-upgrade backups.

## Long paths in 0.3.0

The [0.3.0 connection API](README.md#upgrading-from-021) also
resolves the final destination of every snapshot on Windows. The 0.2.1
staging directory could exceed the legacy Win32 path limit while the
final rename still failed for a long destination. On Windows 11 with
long paths disabled, a directory of 282 UTF-16 code units reproduced
the failure on MVCC creation, import, backup and export. The
[long path test](tests/concurrent.rs) exercises all four operations
and reopens the copies to check their balances.

## Reproduce

Use x64 Rust for MSVC, the Visual Studio C++ build tools and a Windows SDK.
The default build also needs x64 libclang. If the build cannot find it,
set `LIBCLANG_PATH` to the directory containing `libclang.dll`. The
default build fetches Turso from AkiDB's fork with Git, and that
repository has paths longer than 260 characters: run
`git config --global core.longpaths true` once before building. The
SQLite-only build omits both requirements.

For the functional checks, put Python 3.9 or later and stock x64
`sqlite3.exe` on `PATH`. From `products/akidb-s/` or the extracted
source directory, run the following in PowerShell.
Choose `default` for both engines or `bundled` for SQLite alone.

```powershell
$build = 'default'
$options = @('--locked', '--target', 'x86_64-pc-windows-msvc')
if ($build -eq 'bundled') {
    $options += @('--no-default-features', '--features', 'bundled')
}
cargo test @options --release --no-fail-fast
if ($LASTEXITCODE -ne 0) { throw 'Tests failed' }
cargo build @options --release --example qualification
if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
$target = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { 'target' }
$binary = Join-Path $target 'x86_64-pc-windows-msvc/release/examples/qualification.exe'
$receipt = Join-Path $target "windows-$build-$([guid]::NewGuid()).json"
python scripts/qualify-windows.py --profile $build --binary $binary --sqlite3 (Get-Command sqlite3.exe).Source --cycles 20 --output $receipt
if ($LASTEXITCODE -ne 0) { throw 'Qualification failed' }
```

The runner uses disposable databases under a temporary directory with
spaces, an apostrophe and non-ASCII characters. Each profile must match
the features reported by the executable. The JSON receipt contains the
source manifest hash, executable and CLI hashes, engine settings and all
recovery outcomes.

The Windows CI workflow runs the two profiles separately with three cycles
per phase and retains a receipt for each successful job.

For the 1.0.0 default profile, also run the [upgrade rehearsal](README.md#upgrading-from-030)
and [sustained application test](GA.md#sustained-load). Use a new results path
for each run. Set `PYTHONUTF8=1` when redirecting output on a legacy console.
Record the OS build and volume type with the results.

To repeat the larger interchange and transaction tests, use the default
build in a fresh PowerShell session. These checks can take tens of minutes
and need room for several copies of a roughly 260 MB database.

```powershell
$env:AKIDB_S_DIFFERENTIAL_BATCHES = '20000'
$env:AKIDB_S_VOLUME_ROWS = '50000'
cargo test --locked --release --no-fail-fast --target x86_64-pc-windows-msvc `
    --test common_sql --test interchange -- --nocapture mixed_batches_match_sqlite indexed_wal_records
if ($LASTEXITCODE -ne 0) { throw 'Extended tests failed' }
```

## Checkpoint recovery in 0.2.1

The default build includes four regression tests for the
[interrupted checkpoint fix](README.md#interrupted-checkpoints).
To run these tests separately, use the following PowerShell command.

```powershell
cargo test --locked --release --target x86_64-pc-windows-msvc --test checkpoint
```

The Windows Server 2025 build runs the default test suite before packaging.
The ZIP's `qualification.json` contains the recovery and workload results
for the packaged executable.

## Earlier Windows 11 results

These extended tests used [revision 0386409](https://github.com/defai-digital/akidb/commit/038640946ea876642eb082e74a9ecc404d23a21e).
They cover the Windows path fixes and predate the 0.2.1 checkpoint fix.
The manifest hashes below refer to that earlier build.

The 2026-12-13 UTC run used Windows 11 Pro build 26300.10251 on an AMD
Ryzen 7 5825U, local NTFS, Rust 1.99.0 MSVC, libclang 19.1.5, Python
3.12.10, bundled SQLite 3.55.0, stock SQLite CLI 3.55.0 and Turso 0.8.4.
These results describe that configuration. Windows Application Control
blocked some unsigned test programs and build scripts, including an
attempt to build from scratch with Rust 1.100.1. The successful runs used
the Rust 1.99.0 build directory with its compiled dependencies.

Both feature sets passed Clippy with warnings denied. In release mode
the default build passed 57 tests and the SQLite-only build passed 25.
Neither skipped any tests. These runs used the workflow's PowerShell
commands on a local Windows host.

A separate stress run repeated 11 tests 100 times each, including
concurrent first opens, competing backups, foreign-key conflicts, path
aliases and migration. All 1,100 executions passed and left no temporary
files behind.

| Build | Engine | Forced exits | Acknowledged commits recovered | Truncated journal copies verified |
| --- | --- | ---: | ---: | ---: |
| SQLite only | SQLite WAL | 80 | 5,160 | 60 |
| Default | SQLite WAL | 80 | 5,160 | 60 |
| Default | Turso MVCC | 80 | 5,160 | 60 |
| Total | | 240 | 15,480 | 180 |

All acknowledged transactions survived. Each engine ran 20 cycles per
phase with a transaction open, during commit, after acknowledgement and
during checkpoint. Of the 60 commit attempts interrupted after journal
growth and before a completion report, 20 recovered the entire final
transaction and 40 recovered none of it. No partial transaction was
observed. Every recovered file passed integrity checks and retained a
new write across another reopen.

The stock CLI read the SQLite working file, standalone SQLite backup and
SQLite export from an MVCC backup. It rejected the native MVCC files as
expected. Four-writer checks on disjoint rows, one hot row and mixed reads
and writes verified 1,800 writes and 150 reads across all three runs.
These checks measure correctness. The probe sets the busy timeout to zero
to observe conflicts. Application connections default to five seconds.

The extended differential test matched 20,000 batches per engine.
Both engines committed 14,635 and rejected 5,365 at matching statement
positions. The indexed migration test imported 50,000 articles and
50,000 linked rows from an active SQLite WAL database. After native
backup, restore and export, both tables and the view matched in both
directions. The next generated ID exceeded the highest deleted ID.
This run took about 25 minutes.

In a separate round trip, Windows imported a SQLite file
created on macOS, added a row in MVCC, took a native backup, reopened it
and exported it to SQLite. The macOS CLI verified integrity, foreign keys,
Unicode, blobs, NULLs, the sequence counter and both header pragmas.

| Verification input or receipt | SHA-256 |
| --- | --- |
| Source manifest | `78359d78dc37b031874ccb25833622c1d6b17f89ed78b108518f872b837eab50` |
| SQLite-only receipt | `e654dfdbbfd4ac12505f9f819fa377df0ed1ceaf39c8c878c1140d2ace91fb48` |
| Default receipt | `87e40273e68ceee979e9d157f05e08d345cb15a06c03947e8d2b633eb957989e` |

The manifest hashes the working file bytes of the Cargo manifest and
lockfile, Rust sources, tests, examples, Windows runner and shared Python
checks. The recorded checkout used LF line endings. A checkout that
converts files to CRLF will produce a different digest.

## Storage limits

Use a private local directory. Both backends reject hard-linked main files,
alternate streams, UNC paths and device paths. Keep one stable filename
per database and leave its journals in place. Use a lowercase `.db`
extension for MVCC. Tests on a volume with 8.3 names enabled confirmed
that opening the short name reuses the long name's WAL. Backup and export
also succeeded when generated staging paths exceeded 260 UTF-16 units.

This evidence covers process termination on one Windows x64 host. Physical
power loss, media failure, network storage, concurrent processes, Windows
ARM64 and system SQLite builds remain outside this qualification.
