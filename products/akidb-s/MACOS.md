# AkiDB-S macOS qualification

**AkiDB-S 0.2.0 Rust preview · AkiDB v2.2.0.** The Apple Silicon checks
cover transactional SQL, concurrent writes, backup, migration and recovery
in one application process. For the earlier release's measurements and
four archived reports, see the [v2.1.0 record](https://github.com/defai-digital/akidb/blob/v2.1.0/products/akidb-s/MACOS.md).

## Local APFS runs

The two M5 Max runs used the same eight release executables. Each binary's SHA-256,
test inventory and configuration matched across the two filesystems.

| APFS volume | Feature sets | Test executions | SIGKILL runs | Acknowledged commits recovered | Incomplete journal copies verified |
| --- | ---: | ---: | ---: | ---: | ---: |
| Case-insensitive | 8 | 304 | 960 | 61,920 | 720 |
| Case-sensitive | 8 | 304 | 480 | 30,960 | 360 |
| Combined | 8 on each | 608 | 1,440 | 92,880 | 1,080 |

All acknowledged commits survived. No open transaction leaked into a
recovered database. Of the 360 kills after journal growth without a commit
acknowledgement, 120 recovered the final transaction in full and 240
recovered none of it. No partial transaction was observed. All 1,080
deliberately incomplete appends were rejected on the copies.

Each volume ran all combinations of bundled or system SQLite, Turso enabled
or disabled, and `macos-fullfsync` enabled or disabled. The four dual-engine
profiles ran 53 tests each and the four SQLite-only profiles ran 23 each.
No tests were ignored. Across both volumes, the workload checks also
confirmed 14,400 committed writes and 1,200 reads.

| Verification input or receipt | SHA-256 |
| --- | --- |
| Source manifest | `6635dbd6ea716a1b30cfd6089a37f1bbf0433b6a2ad801aa9c458134d159cd6d` |
| Local default executable | `86d0832284fee16f4fd099209f5338ca459fbea4a3e3ad4cf9ee36129829ea90` |
| Case-insensitive receipt | `54fcdfc92e29756e4ffbccfc0c43371b3fad69b7bf5e15dac08579b3d10cef33` |
| Case-sensitive receipt | `d37e854aca0bc84d44fca46336654d24e1069f1b603ed4ec7f61ebad27b68f51` |

## CI and distribution builds

The macOS 26 CI job runs the full eight-profile suite with at least three
cycles per engine and recovery phase. The [Apple Silicon diagnostic ZIP](https://github.com/defai-digital/akidb/releases/download/v2.2.0/akidb-s-0.2.0-macos-arm64.zip)
ships a separate build of the default dual-engine utility. Its
`qualification.json` ties the executable hash and Git revision to the
probe results, four recovery phases and concurrent workloads. It uses
at least five cycles per engine and phase. These runs are separate from
the local APFS totals.

After verifying the download against its companion SHA-256 file, unpack
the ZIP and follow `RUN.md`. The utility uses disposable files and the
stock SQLite CLI. To embed the library, use the [Rust source](README.md#install-and-run).

## Scope

The subject is the AkiDB-S 0.2.0 Rust preview for a single process with
multiple connections on a local Mac. The two backends are SQLite WAL and
the embedded Turso 0.8.4 MVCC engine. The checks exercise database files
owned by the application. They make no network or cloud database calls.

| Local environment | Recorded on 2026-12-13 UTC |
| --- | --- |
| Runtime | macOS 27.2.1 build 26B131, Apple M5 Max, native arm64 |
| Tools | Xcode 27.2, SDK 27.2, rustc 1.100.1, `aarch64-apple-darwin` |
| SQLite | Bundled 3.55.0, macOS library and `/usr/bin/sqlite3` 3.54.0 |
| Qualification executable | arm64 Mach-O, minimum OS 26.0, system libraries and frameworks only, local signature verification |
| Storage | Local APFS and a separate case-sensitive APFS disk image |

The diagnostic utility targets macOS 26.0 or later on Apple Silicon.
It has an ad hoc signature. Intel Macs, multiple application processes,
network filesystems, physical power loss, Developer ID distribution and
Apple notarization remain outside this qualification.

## Reproduce

On an Apple Silicon Mac with Rust, Xcode command line tools, libclang, and
Python 3.9 or newer, start in the AkiDB-S package directory. This is
`products/akidb-s/` in the repository or the extracted `akidb-s-0.2.0/`.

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
MACOSX_DEPLOYMENT_TARGET=26.0 AKIDB_S_DIFFERENTIAL_BATCHES=20000 \
  cargo test --locked --release \
  --test common_sql mixed_batches -- --nocapture
MACOSX_DEPLOYMENT_TARGET=26.0 AKIDB_S_DIFFERENTIAL_BATCHES=20000 \
  cargo test --locked --release \
  --no-default-features --features turso-preview \
  --test common_sql mixed_batches -- --nocapture
MACOSX_DEPLOYMENT_TARGET=26.0 AKIDB_S_VOLUME_ROWS=50000 \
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
  on the same row. Readers keep an old snapshot until commit. AkiDB-S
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

## Extended observations

In separate 0.2.0 release builds on the same Mac, both bundled and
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
| SQLite WAL | 0.039 ms | 3.889 ms |
| Turso MVCC | 0.153 ms | 8.018 ms |

These timings come from one host with other checks running. Measure the
application workload before selecting the extra synchronization option.
Neither setting was tested against physical power loss.
