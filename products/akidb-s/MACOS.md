# AkiDB-S macOS qualification

**v2.1.0 release evidence recorded on 2026-12-13.** The single-process Rust preview passed functional
qualification on macOS 27.2.1 (Apple M5 Max) and macOS 26.7.3 (virtual
Apple M1 on GitHub Actions). All four release runs used the same source manifest and
passed the same test inventory. Each build has its own executable hashes.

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
| Source manifest | `a4339c76b861ab3cce08f4391cf617dc6c77833977658d6d1fe7d6145679d75e` |
| Local default executable | `0f1f93b8fdc9fc72cab6a8b65bdf82c30d01d5c00cd10f4f07ef7f2ecfeec5ba` |
| Case-insensitive receipt | `4b68d3f2831066c567512f5a030c4b833f6fe7503dc06c396e9fb4f96df9a158` |
| Case-sensitive receipt | `87ec692964033dead1f5ab5289fe36fc83ad12e977d9aea91ae8a02bd82292e8` |

## CI and distribution builds

The [Apple Silicon qualification kit](https://github.com/defai-digital/akidb/releases/download/v2.1.0/akidb-s-0.1.0-macos-arm64.zip)
includes the four JSON receipts, the default test utility, and checksums.
Use the [Rust package](README.md#install-and-run) to embed AkiDB-S in your app.

The two runs below are separate from the APFS totals above. Both used case-insensitive
APFS. Each passed 304 tests across eight release builds and verified 7,200
writes and 600 reads. Every acknowledged commit was recovered.

| Build | SIGKILL runs | Acknowledged commits recovered | Incomplete journal copies verified |
| --- | ---: | ---: | ---: |
| [macOS 26.7.3 CI](https://github.com/defai-digital/akidb/actions/runs/49120281433/job/151099776187) | 144 | 9,289 | 108 |
| macOS 27.2.1 distribution build | 240 | 15,483 | 180 |

The CI runner used build 25G342, SDK 26.5, rustc 1.100.1, bundled SQLite
3.55.0, and system SQLite 3.51.0. It ran at least three cycles per engine
and phase. The M5 Max distribution build used five cycles, remapped local
source paths, and stripped symbols. The arm64 `qualification` utility in
the GitHub download matches the distribution receipt's default profile.
It exercises disposable databases. Its local signature is ad hoc.

| Verification input or receipt | SHA-256 |
| --- | --- |
| macOS 26.7.3 CI receipt | `55f51eca32e044540359e55f30c051abc9ac2f8953fa6bb5ffaa2e0fe5c4d6e3` |
| macOS 27.2.1 distribution receipt | `e9f15335b9349361f11a09111995bdb39a44698021baa6eaffdb690a55eb71d6` |
| Distribution default executable | `c087629bbce33306d2a54e4f592053ac14bf510d2f94840709556c9084960c2c` |

## Scope

The subject is the AkiDB-S 0.1.0 Rust preview for a single process with
multiple connections on a local Mac. The two backends are SQLite WAL and
the embedded Turso 0.8.4 MVCC engine. The checks exercise database files
owned by the application. They make no network or cloud database calls.

| Local environment | Recorded on 2026-12-13 |
| --- | --- |
| Runtime | macOS 27.2.1 build 26B131, Apple M5 Max, native arm64 |
| Tools | Xcode 27.2, SDK 27.2, rustc 1.100.1, `aarch64-apple-darwin` |
| SQLite | Bundled 3.55.0, macOS library and `/usr/bin/sqlite3` 3.54.0 |
| Qualification executable | arm64 Mach-O, minimum OS 26.0, system libraries and frameworks only, local signature verification |
| Storage | Local APFS and a separate case-sensitive APFS disk image |

The CI runner built and ran its own executables on macOS 26.7.3. The
downloadable utility was exercised on macOS 27.2.1 and has a minimum
deployment target of 26.0. Hardware coverage is limited to the virtual
Apple M1 and physical M5 Max described above. Intel Macs, multiple
application processes, network filesystems, physical power loss,
Developer ID distribution, and Apple notarization are outside this result.

## Source checkout after v2.1.0

On 2026-12-13 UTC the M5 Max repeated both local APFS runs with the
Windows path changes, the updated snapshot code and the shared recovery
checks. The same eight executables ran on both volumes. All 608 test
executions passed. All 92,880 acknowledged commits survived 1,440 forced
exits, and all 1,080 incomplete journal copies passed verification.
These are separate local results. The v2.1.0 kit retains the original
release binaries and receipts.

The locally packaged source also passed extended checks in temporary
directories containing quotes and non-ASCII characters. Bundled and
system SQLite each matched MVCC on 20,000 transaction batches. The
default build preserved 50,000 articles and 50,000 linked rows through
import, native backup, restore and SQLite export.

| Verification input or receipt | SHA-256 |
| --- | --- |
| Source manifest | `b8e40a8c779d7641126a040d72bc8da065d9142c8d062ac01b70acf06e85bc10` |
| Case-insensitive receipt | `63898fdb077a49ef42370ff868b51dc9d9adc75cd33ee2f5bcd66b99434bf639` |
| Case-sensitive receipt | `3a5481c0525059ceac38062df79d77047bb72709847d26d2cd3fa06c2cfdd7e3` |

## Reproduce

On an Apple Silicon Mac with Rust, Xcode command line tools, libclang, and
Python 3.9 or newer, start in the AkiDB-S package directory. This is
`products/akidb-s/` in the repository or the extracted `akidb-s-0.1.0/`.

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
the Rust sources, examples and tests, and the runner itself. The newer
checkout also hashes the shared checks in `scripts/qualification.py`.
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

The extended Cargo tests and additional local stress probes used synthetic
data. Their counts are separate from the qualification receipts and the totals above.

- Both bundled and system SQLite matched Turso for 20,000 batches per
  pairing. Each run committed 14,635 batches and rejected 5,365 at matching
  statement positions. Deliberately misreporting the failing index in a
  disposable copy caused the differential test to fail at seed 0, step 18.
- The indexed migration test completed with 50,000 articles and 50,000
  linked rows. It compared both directions of the data, view and links
  after import, native backup, restore and export. The next generated id
  stayed above the deleted high-water mark. The v2.1.0 run took 576.65
  seconds while other checks were active. Budget time for large migrations.
- A first-open stress test started eight SQLite writers together 1,000
  times, alternating missing paths and zero-byte files. All 8,000 inserts
  succeeded. A separate 128-descriptor process completed 256 rounds per
  backend of opening, rolling back, reading and periodically backing up.
- Each of SQLite WAL, Turso MVCC and Turso with a foreign-key schema
  completed 3,200 transfers between pairs of accounts. All 90 snapshots
  taken during writes preserved the sum for each pair and showed
  nondecreasing transfer counts.
- A separate four-writer process was killed 120 times on shared and
  disjoint accounts. All 43,316 acknowledged transfers survived. Another
  52 transfers completed without an observed acknowledgement. Each worker's
  recovered ledger was contiguous, with at most one such extra transfer.
  Credits and debits matched every ledger.
- On a private 256 MiB case-sensitive APFS image with less than 12 MiB
  free, both engines rejected a 16 MiB write. SQLite backup, MVCC backup
  and SQLite export also failed without publishing a partial snapshot.
  After freeing space, the original data passed integrity checks and both
  a live session and a reopened database could write again.

## Synchronization cost

Both defaults use `synchronous=FULL`. The optional `macos-fullfsync`
feature also requests `PRAGMA fullfsync=ON`. The following medians include
retries in the 200-write disjoint-key workload on the case-insensitive
volume, using the bundled SQLite build.

| Backend | Default median | With `macos-fullfsync` |
| --- | ---: | ---: |
| SQLite WAL | 0.038 ms | 3.912 ms |
| Turso MVCC | 0.138 ms | 7.985 ms |

These timings come from one host with other checks running. Measure the
application workload before selecting the extra synchronization option.
Neither setting was tested against physical power loss.
