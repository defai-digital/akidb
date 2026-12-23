# Embedded MVCC patches

See [source provenance](UPSTREAM.md) for the import revision and maintenance
policy. The table records the changes inherited from the former AkiDB
maintenance branch. The tests and measurements below are historical results
from that checkout, which also contained the full upstream test harness.

## Patch list

Entries marked "New here" originated on this branch.

| Commit | Change | Upstream source | Check |
| --- | --- | --- | --- |
| `1b2a99b09` | When a group-commit waiter drops its `COMMIT` after the leader issued the record, the leader notifies the readers that depend on that waiter. Before, such a reader's `COMMIT` waited forever. | `2b594ab796a2` | `dropped_waiter_after_log_tx_releases_its_commit_dependents` in `core/mvcc/database/group_commit_tests.rs` |
| `e571447db` | `OpenWrite` reuses the statement's main pager and cached MVCC store. Before, it looked both up on every call. | `2045da57257d` | No test added here. Upstream measured the two lookups as half the cost of `op_open_write`. |
| `76de43794` | An explicit commit runs the same cleanup whether it finishes at once or resumes after I/O | `bdd6062af9ac` | CDC transaction IDs and repeated `RELEASE` on an attached database with injected I/O yields. Also lets the `io_memory_yield` test build compile without `fts`. |
| `fc97d2c2e` | Commit state is built in its box, and Unix write vectors are sized to the batch | `d2f1d510626f`, `233d360a696c` | MVCC transaction path, and byte order across the vectored-write limit |
| `a87c3a2cf` | A passive checkpoint keeps table and index data after a concurrent `ALTER` | `20dd1c153be4` | Checkpoint pause and reopen tests in `core/mvcc/database/tests.rs` |
| `b1e5398a2` | Vectored WAL appends reuse the input pages on completion | `1823e12eab2f` | Deferred visibility, raw frame order and the rolling checksum across two batches |
| `84b46d7a9` | Rolling back `DROP TABLE` restores TEMP triggers on that table | `98371195b13a` | `sqlite/conformance/sqlite-sqltests/temp_trigger.sqltest`, main and attached tables |
| `adaf5e0fa` | Type lookup skips lowercasing when no custom type is registered | `7b9396eec576` | 8,000 fewer allocations across 1,000 prepared eight-column `INSERT` statements |
| `2513b246c` | `turso_core` builds with the `fts` feature on Rust 1.100.1 | `28972ff38240` | `cargo check -p turso_core --features fts`, and the SQL conformance runner builds |
| `5bb79b033` | Toolchain pinned to Rust 1.100.1 | New here | The checks below ran on this compiler |
| `9bceb1da8` | Unit tests that simulate a restart remove only their own entry from the process-wide database registry. Before, they cleared the whole registry and broke tests running beside them. Test code only. | `c7588f4036d8` | `mvcc::database::tests::` passed 40 of 40 runs. It failed 5 of 42 before. |
| `5c39d51b4` | The B-tree cursor releases the empty root page after the read completes. | `b29244aff3ff1` | `seek_to_last_on_empty_table_releases_root_page` |
| `2b118d812` | MVCC finds schema entries once per log build and reads their current versions in each commit chunk. | `23ffc036717a` | Index recovery across multiple commit chunks, with and without a base checkpoint |
| `3bcdc202b` | Reclaim expired registry entries as new database identities accumulate. Keep live handles and pending opens. | New here | `registry_discards_expired_databases_but_keeps_live_and_opening_entries` and `registry_keeps_concurrent_file_aliases_shared_while_databases_expire` |
| `4cb4e30b5` | Use sad-chrono 0.5.2 for the workspace date API after the maintenance notice RUSTSEC-2026-0543. | New here | Date functions, the core suite and both SQL conformance suites in both journal modes |

## Checks for the registry and date updates

On 21 December 2026, Apple Silicon, Rust 1.100.1, the core suite with
`io_memory_yield` passed 2,531 tests and skipped 17. All 30 parser tests
passed. The core also built with the `simulator` feature.

A counting Rust allocator measured the live bytes after dropping the
database, session and rows for each of 100,000 unique backup copies. With
the registry change the native path ended at 49,336 bytes and AkiDB-S at
49,505 bytes. On the prior product revision `ef77698` the native path
ended at 49,957,564 bytes. These are allocator samples from macOS, not
resident memory or duration qualification. The registry prunes when it
grows to at least 64 entries and twice the last retained size. It uses
the existing lock and checks weak reference counts without opening files
or taking new strong references.

The debug profile intentionally uses a 32 KiB hash join budget to exercise
spills. Twelve WAL bytecode snapshots expect the 64 MiB production budget.
Run those snapshots with the matching budget and no snapshot updates.

```sh
cargo build --locked -p sqltest --config 'profile.dev.package.turso_core.debug-assertions=false'
cd sqlite/conformance
for corpus in sqlite-sqltests turso-sqltests; do
  ../../target/debug/sqltest run "$corpus" --backend rust --snapshot-mode no -j 4
  ../../target/debug/sqltest run "$corpus" --backend rust --snapshot-mode no -j 4 --mvcc
done
```

| Corpus | WAL passed / skipped | MVCC passed / skipped |
| --- | ---: | ---: |
| SQLite | 14,299 / 5 | 13,674 / 630 |
| Turso | 1,627 / 341 | 1,479 / 489 |
