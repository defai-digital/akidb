# AX DB-S macOS qualification

The [current source](README.md) targets Apple Silicon on macOS 27 or later.
The [qualification runner](scripts/qualify-macos.py) checks eight release
configurations, process recovery, managed transactions and file interchange.
The [published diagnostics](#ci-and-distribution-builds) are version-specific.

## Local APFS runs for 1.0.0

On 2026-12-15, [`1416bc0`](https://github.com/defai-digital/ax-db/commit/1416bc01516b34b75de2bae71cbcbb7eaf848051)
passed on an Apple M5 Max, macOS 27.2.1,
Rust 1.100.1, with a macOS 26.0 deployment target. Each volume ran 127
tests in each of four dual-engine configurations and 31 tests in each of
four SQLite-only configurations. These span the bundled and system SQLite
libraries with and without `macos-fullfsync`. The test inventories and
binary hashes matched across volumes. The [runner](scripts/qualify-macos.py)
recorded the same source manifest for both runs.

```text
f104cf155920a70fe27c9f15c6f239f3c618ee46a7a84aa3cf5d8f6a557850ba
```

| APFS volume | Test executions | Forced exits | Acknowledged commits recovered | Incomplete journal copies checked |
| --- | ---: | ---: | ---: | ---: |
| Case-insensitive | 632 | 960 | 61,920 | 720 |
| Case-sensitive | 632 | 480 | 30,960 | 360 |
| Combined | 1,264 | 1,440 | 92,880 | 1,080 |

Every acknowledged transaction was present. No uncommitted write was
visible. Each recovered database passed integrity checks and accepted a
new write. This measures process interruption while the OS stays up.
Separate ownership tests exercise process death during a managed write
and takeover by the next owner.

The [upgrade rehearsal](README.md#upgrading-from-030) passed with 0.1.0,
0.2.1 and 0.3.0 on both engines, including a pending delete at process exit.
Both generations of backups passed verification and restore. An occupied
destination stayed unchanged. The old application reopened and wrote to
its own restored pre-upgrade backup.

Additional local tests covered these workloads.

- Both the bundled and system SQLite comparison runs matched all
  20,000 generated transaction batches with MVCC. Each accepted 14,635
  and rejected 5,365. Each interchange run preserved 50,000 articles and
  50,000 linked rows through migration and backup.
- Twenty additional rounds alternated one and eight test threads.
  All 1,900 test executions passed across the managed session, foreign
  key, process, checkpoint, concurrency, interchange and restore suites.
- A 200 MiB disposable APFS volume with less than 8 MiB left failed eight
  operations as expected. Both engines rejected an oversized write,
  backup and restore. Import and export also failed without publishing
  incomplete files. All source checks and retries passed after making room.
- A 1 GiB and a 10 GiB payload were verified byte for byte across SQLite
  backup and restore, MVCC import, rollback, commit, reopen, native backup
  and restore, and SQLite export. Each used deterministic 512 KiB BLOBs.
  The 10 GiB run reached about 52.4 GiB maximum resident memory. Allow
  headroom for the engine and multiple temporary copies.
- Verification and restore rejected 20 structurally damaged backups,
  including a complete extra page on a native MVCC backup. A change to
  a BLOB byte can leave a valid database structure. Verify an independent
  checksum before restoring a backup.
- In 100,000 races between parent deletion and child insertion, exactly
  one side committed in every pair. No orphan remained after reopening.
  This exercises the managed writer reservation. The foreign key schema
  still serializes writers.

A separate contention test used 64 writers and 100 requests per
writer against one row. It ran three times per configuration on the
same host with `WritePolicy::Immediate`. Without application retries,
19,157 of 19,200 requests committed. With a limit of 12 retries before
the transaction callback started, all 19,200 committed after 19 begin
retries in total. Every committed counter value matched its audit row
after reopen. Contention depends on scheduling and load. An application
must still handle exhausted attempts and uncertain commit outcomes.

### Four hours of active load

The [sustained workload](GA.md#sustained-load) on `1416bc0` used four
writers and one observer per profile, with `--seconds 14400 --pause-ms 40`.
The host slept and resumed during the run on 15 December 2026 UTC.
The active timer recorded 14,400.12 seconds over 38,206.72 seconds of wall
time. This measures cumulative activity across sleep and wake. Uninterrupted
four-hour and 72-hour runs remain unverified.

| Profile | Acknowledged commits | Reads | Live restores verified |
| --- | ---: | ---: | ---: |
| SQLite WAL | 1,095,456 | 1,144,555 | 7,069 |
| MVCC concurrent | 1,160,031 | 1,131,061 | 7,047 |
| MVCC immediate | 1,156,731 | 1,131,034 | 7,047 |
| MVCC with foreign keys | 1,086,292 | 1,124,791 | 7,027 |
| Total | 4,498,510 | 4,531,441 | 28,190 |

All per-writer counters matched after reopen. The workload also checked
257,054 explicit rollbacks, 257,054 immediate constraint rejections and
128,342 deferred constraint rejections. Integrity and foreign key checks
passed on the SQLite database and the SQLite exports of each MVCC profile.

The [release plan](GA.md) describes ongoing checks and deployment limits.
The historical figures below belong to their respective versions.

## Local APFS runs for 0.3.0

On 2026-12-15, the [published beta](https://github.com/defai-digital/ax-db/releases/tag/v2.3.0)
passed eight release configurations on an Apple M5 Max running macOS 27.2.1.
Each volume ran four dual-engine configurations with 105 tests each and
four SQLite-only configurations with 25 tests each. The executable hashes
and test inventories matched between the two volumes.

| APFS volume | Test executions | SIGKILL runs | Acknowledged commits recovered | Incomplete journal copies verified |
| --- | ---: | ---: | ---: | ---: |
| Case-insensitive | 520 | 960 | 61,923 | 720 |
| Case-sensitive | 520 | 480 | 30,960 | 360 |
| Combined | 1,040 | 1,440 | 92,883 | 1,080 |

All acknowledged commits were present after reopening, with no uncommitted
changes visible. Recovered databases passed integrity checks and accepted
new writes. The [extended runs](#reproduce) also matched 20,000 generated
batches with each SQLite build and preserved 50,000 articles and 50,000
linked rows through migration, backup, restore and export.

## Development checks for 0.4.0-dev.1

On the same Mac on 2026-12-15, the [development build](https://github.com/defai-digital/ax-db/commit/2eb7ef4fe19350a5516ca1dab6fe4003f41abfe0)
passed 112 tests per dual-engine configuration and 25 per SQLite-only
configuration. The eight executable hashes and test inventories matched
between volumes. The source manifest for the two runs was
`03e1f6d5403ef250abeff1d141a715ff4ed0d737ac9f1a64379ec8c608006e38`.

| APFS volume | Test executions | SIGKILL runs | Acknowledged commits recovered | Incomplete journal copies verified |
| --- | ---: | ---: | ---: | ---: |
| Case-insensitive | 548 | 960 | 61,922 | 720 |
| Case-sensitive | 548 | 480 | 30,960 | 360 |
| Combined | 1,096 | 1,440 | 92,882 | 1,080 |

Every acknowledged commit survived. The number of acknowledgements
depends on whether the interrupted commit finishes before the kill.
Both [extended differential runs](#reproduce) matched 14,635 commits
and 5,365 rejections. The 100,000-row migration round trip also passed.

The [upgrade test](scripts/qualify-upgrade.py) passed with 0.1.0, 0.2.1
and 0.3.0 on both engines. Separately, a 200 MiB APFS image with under
6 MiB free forced failures on 16 MiB writes in both engines, both native
backups, SQLite import and MVCC export. The source data survived each
failure and no incomplete destination was published. Retrying after
freeing space succeeded in all six cases.

## Local APFS runs for 0.2.1

These historical figures apply to v2.2.1. See also the
[v2.1.0 record](https://github.com/defai-digital/ax-db/blob/v2.1.0/products/akidb-s/MACOS.md).

The two M5 Max runs used the same eight release executables. Each binary's SHA-256,
test inventory and configuration matched across the two filesystems.

| APFS volume | Feature sets | Test executions | SIGKILL runs | Acknowledged commits recovered | Incomplete journal copies verified |
| --- | ---: | ---: | ---: | ---: | ---: |
| Case-insensitive | 8 | 320 | 960 | 61,920 | 720 |
| Case-sensitive | 8 | 320 | 480 | 30,961 | 360 |
| Combined | 8 on each | 640 | 1,440 | 92,881 | 1,080 |

All acknowledged commits survived. No open transaction leaked into a
recovered database. Of the 359 kills after journal growth without a commit
acknowledgement, 119 recovered the final transaction in full and 240
recovered none of it. No partial transaction was observed. All 1,080
deliberately incomplete appends were rejected on the copies.

Each volume ran all combinations of bundled or system SQLite, Turso enabled
or disabled, and `macos-fullfsync` enabled or disabled. The four dual-engine
profiles ran 57 tests each and the four SQLite-only profiles ran 23 each.
No tests were ignored. Across both volumes, the workload checks also
confirmed 14,400 committed writes and 1,200 reads.

| Verification input or receipt | SHA-256 |
| --- | --- |
| Source manifest | `b2c10936d615156c1bcb91dce2f4f9ef4e0f9aaa4808bd1f05ed4919d61715a1` |
| Local default executable | `295e92944b06a5f4d26aca74f3b28f580668b8a648668bd00179262f0e785cd3` |
| Case-insensitive receipt | `1fbf5e545da276bb5777c8e0929091a29b5dd346171bf958c7f5eab9ce2e8d40` |
| Case-sensitive receipt | `b92755c81cb23b85bdd8dfe08fcb1729dd418494618df9f01ecba3c69db06434` |

## CI and distribution builds

The [1.0.0 package run](https://github.com/defai-digital/ax-db/actions/runs/49505934134)
passed on macOS 26.7.3 arm64. After download the extracted diagnostic
passed checksum and ad hoc signature checks on macOS 27.2.1. Both engines
passed a fresh set of recovery and workload probes. See the
[platform record](GA.md#platform-evidence) for the revision and counts.

The [eight-profile CI job](https://github.com/defai-digital/ax-db/actions/runs/49505934717)
on the same revision ran on a virtual Apple M1 with macOS 26.7.3 and
case-insensitive APFS. It passed 632 tests, recovered 9,288 acknowledged
commits across 144 forced exits and checked 108 incomplete journal copies.
The source manifest matched the [local 1.0.0 runs](#local-apfs-runs-for-100).
These counts are separate from the package and local results.

The [1.0.0 Apple Silicon diagnostic ZIP](https://github.com/defai-digital/ax-db/releases/download/v2.4.1/akidb-s-1.0.0-macos-arm64.zip)
ships a separate build of the default dual-engine utility. Its
`qualification.json` ties the executable hash and Git revision to the
probe results, four recovery phases and concurrent workloads. It uses
at least five cycles per engine and phase. These runs are separate from
the local APFS totals.

After verifying the download against its companion SHA-256 file, unpack
the ZIP and follow `RUN.md`. The utility uses disposable files and the
stock SQLite CLI. To embed the library, use the [Rust source](README.md#install-and-run).

## Scope

The checks cover AX DB-S in a single process with
multiple connections on a local Mac. The two backends are SQLite WAL and
the embedded Turso 0.8.4 MVCC engine. The checks exercise database files
owned by the application. They make no network or cloud database calls.

| Local environment for 0.2.1 | Recorded on 2026-12-13 UTC |
| --- | --- |
| Runtime | macOS 27.2.1 build 26B131, Apple M5 Max, native arm64 |
| Tools | Xcode 27.2, SDK 27.2, rustc 1.100.1, `aarch64-apple-darwin` |
| SQLite | Bundled 3.55.0, macOS library and `/usr/bin/sqlite3` 3.54.0 |
| Qualification executable | arm64 Mach-O, minimum OS 26.0, system libraries and frameworks only, local signature verification |
| Storage | Local APFS and a separate case-sensitive APFS disk image |

The diagnostic utility targets macOS 27.0 or later on Apple Silicon.
It has an ad hoc signature. Intel Macs, multiple application processes,
network filesystems, physical power loss, Developer ID distribution and
Apple notarization remain outside this qualification.

## Reproduce

On an Apple Silicon Mac with Rust, Xcode command line tools, libclang, and
Python 3.9 or newer, start in the AX DB-S package directory. This is
`products/ax-db-s/` in the repository or the extracted source directory.

```sh
python3 scripts/qualify-macos.py --cycles 20
```

The runner builds with `--locked --release`, checks Mach-O metadata and
linkage, runs the integration suites, then exercises each enabled engine.
It writes a timestamped JSON receipt to the Cargo target directory on
success. Use `--output NEW_FILE` to choose a fresh path. The receipt
includes the OS, filesystem, CPU, SDK, compiler, feature flags, executable
hashes, engine identities, passing test names, individual recovery records
and workload results. The source digest covers `Cargo.toml`, `Cargo.lock`,
the Rust sources, examples and tests, the runner itself and the shared
checks in `scripts/qualification.py`.

To check the other APFS case mode, set `TMPDIR` to a writable directory on
a case-sensitive APFS volume and run the same command with `--cycles 10`.

The standard suite uses 100 generated transactions per engine and 256
articles for the indexed migration test. For the extended runs, allow
several GiB of free space for 50,000 articles, 50,000 linked rows and
intermediate copies.

```sh
MACOSX_DEPLOYMENT_TARGET=27.0 AKIDB_S_DIFFERENTIAL_BATCHES=20000 \
  cargo test --locked --release \
  --test common_sql mixed_batches -- --nocapture
MACOSX_DEPLOYMENT_TARGET=27.0 AKIDB_S_DIFFERENTIAL_BATCHES=20000 \
  cargo test --locked --release \
  --no-default-features --features mvcc \
  --test common_sql mixed_batches -- --nocapture
MACOSX_DEPLOYMENT_TARGET=27.0 AKIDB_S_VOLUME_ROWS=50000 \
  cargo test --locked --release \
  --test interchange indexed_wal_records
```

## Acceptance checks

- **SQL behavior.** Both engines run the same typed expectations for
  DDL, schema changes, CRUD, UPSERT, IGNORE, REPLACE, RETURNING, rollback,
  nested savepoints, views, triggers, cascading foreign keys, checks,
  uniqueness, strict tables, expression and partial indexes, joins,
  grouping, ordering, pagination, subqueries, recursive CTEs, windows,
  set operations, JSON, dates and NULL semantics. Parameter tests include
  integer extrema, real values, Unicode, embedded NUL, blobs, empty values
  and SQL-looking text.
- **Differential replay.** A deterministic generator chooses batches of
  one to four writes on an indexed inventory with a unique case-insensitive
  key, constraint checks, triggers and a view. Compare acceptance, the
  index of any failing statement, constraint failure and every item
  after each batch. Check aggregate and indexed
  queries and the event history per item every 50 batches. Compare the
  final SQLite export with native rows, including assigned event ids.
  Implicit ids can skip values after rollback, so independent runs compare
  the events for each item without requiring identical generated rowids.
- **Isolation.** Independent writers update adjacent rows and contend
  on the same row. Readers keep an old snapshot until commit. AX DB-S
  serializes new transaction guards and batches on foreign-key schemas.
  Explicit concurrent transactions can exhibit write skew as described
  in the [engine evaluation](QUALIFICATION.md). Tests cover retries,
  cancellation, constraint failures at statement and commit time, and
  coherent snapshots during transfers. Use `Database::with_transaction`
  for scoped decisions. The native Turso 0.8.4 guard defers rollback on
  drop and prepared statements can bypass it. Explicitly finish native
  guards or discard the connection and all statements.
- **Interchange.** Online backup, import, native backup, restore and export
  preserve rows, keys, counters, views, triggers and application metadata
  in the tested schemas. The suite uses all SQLite page sizes from 512 to
  65,536 bytes, sparse rowids and overflow pages. Stock SQLite reads
  standalone snapshots and exports with `-readonly`. It rejects native MVCC
  files. SQLite-only fixtures cover FTS5, R*Tree, generated columns,
  UTF-16, auto-vacuum and WITHOUT ROWID. Import refuses these schemas and
  leaves the source and destination intact.
- **Files.** First-time SQLite writers share the same database. Legacy
  rollback journals transition to WAL after a writer releases its lock.
  Tests cover non-ASCII paths, filesystem aliases, hard links, URI options,
  truncated files, orphan journals, competing backups and existing targets.
- **Crash recovery.** Kill a child with SIGKILL after 64 acknowledged
  two-row commits with another transaction still open, after observing
  journal growth during a larger commit, after that commit acknowledges
  success, and after observing main file growth during checkpoint. The
  larger transaction updates all 128 ledger rows and inserts 128 distinct
  payloads of 16 KiB each. Each payload repeats its row id through the
  entire blob. With no commit acknowledgement the larger transaction can
  be present or absent as a unit. The harness checks all values, integrity,
  a new write and a second reopen. Every engine and feature combination
  must include at least one run without a completion witness for both
  interrupted operations. A missing witness alone cannot prove the exact
  instruction at which the child stopped.
- **Incomplete journal records.** After the committed-phase kill, construct
  three independent copies before opening the original. Keep only one byte,
  half the bytes, or all but the final byte of the last WAL or logical log
  append. Each copy must recover exactly 64 commits, reject the incomplete
  record, pass integrity checks and persist a new write across reopen.
  The intact original must recover 65 commits. These synthetic copies
  are counted separately from process kills. Each invocation runs with
  a private temporary directory. A leftover file fails the run.
- **Workloads.** Four writers perform 50 transactions each on disjoint
  keys, a shared hot key, and a mixed reader/writer workload. The mixed
  run adds 50 reads. Per-key counters and totals must match. These are
  correctness checks. The harness uses a zero busy timeout to observe
  conflicts. Library sessions default to five seconds.

## Interrupted checkpoint regression

The [v2.2.0 packaging job](https://github.com/defai-digital/ax-db/actions/runs/49176857919/job/151280348060)
failed on macOS when the Turso child stopped after syncing the main file
and emptying the logical log, just before clearing the WAL. The driver
reported `WAL has committed frames but logical log header is missing`.
The tag did not produce a GitHub Release.

The 0.2.1 opener handles this state only after checking that the WAL
pages match the main file. A temporary Turso handle completes recovery.
Subsequent sessions use the normal checkpoint protocol. See the
[file handling instructions](README.md#interrupted-checkpoints).

On the M5 Max, a separate stress run watched for the logical log to
reach zero and stopped the child before WAL truncation. Of 201 attempts,
200 captured the target state, 100 with each build. The fixed opener
recovered those 200 images and the three original local reproductions.
Each image contained 65 acknowledged transactions. All 203 passed
checks of the 128 ledger rows, the full 2 MiB payload, integrity, a new
write and a second reopen. These counts are separate from the APFS totals.

Four deterministic tests recreate the file state using a passive
checkpoint on a separate database. They cover multiple transactions,
all eight supported page sizes, four concurrent openers, a subsequent
write, and refusal of missing, damaged, hard-linked or mismatched files.
All four passed 100 consecutive local runs. Reproduce them from the SQL
package directory with the following command.

```sh
cargo test --locked --release --test checkpoint
```

## Extended observations

In separate 0.2.1 release builds on the same Mac, both bundled and
system SQLite matched MVCC on 20,000 transaction batches each. Each
pair committed 14,635 and rejected 5,365 at matching statement positions.
The indexed migration preserved 50,000 articles, 50,000 linked rows and
the deleted high-water mark through native backup, restore and SQLite
export. These targeted checks used temporary paths containing quotes and
non-ASCII characters. Their counts are separate from the APFS suite.

## Synchronization cost

Both defaults use `synchronous=FULL`. The optional `macos-fullfsync`
feature also requests `PRAGMA fullfsync=ON`. The following medians include
retries in the 200-write disjoint-key workload on the case-insensitive
volume, using the bundled SQLite build.

| Backend | Default median | With `macos-fullfsync` |
| --- | ---: | ---: |
| SQLite WAL | 0.045 ms | 4.050 ms |
| Turso MVCC | 0.089 ms | 8.002 ms |

These timings come from one host with other checks running. Measure the
application workload before selecting the extra synchronization option.
Neither setting was tested against physical power loss.
