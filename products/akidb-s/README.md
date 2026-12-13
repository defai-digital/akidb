# AkiDB-S

AkiDB-S is a Rust library for local transactional SQL in one application
process. The preview supports two ways to store data.

| Choose | Use it when | Writer behavior | Stock `sqlite3` |
| --- | --- | --- | --- |
| `Database::open` | Multiple sessions update independent rows | Turso 0.8.4 MVCC with concurrent transactions. Schemas with foreign keys serialize writers. | Use `export_sqlite` to produce a separate SQLite file. |
| `akidb_s::open` | Existing SQLite applications and tools must open the working file | Stock SQLite WAL with one active writer | Opens the working database and backups directly. |

Both paths enable foreign keys, `synchronous=FULL` and a five-second busy
timeout. The [engine evaluation](QUALIFICATION.md) records the isolation,
recovery and performance evidence behind this choice. This is a preview.
Keep a verified backup of important data. See the [macOS qualification
record](MACOS.md) for the tested build, cases and remaining limits.

## Install and run

Use a path dependency from a Rust application. The package has its own
Cargo workspace and lockfile. Building the default profile requires a C
compiler and libclang. The example uses `futures-executor` to drive the
async API. No database service is required.

```toml
[dependencies]
akidb-s = { path = "../akidb/products/akidb-s" }
futures-executor = "0.3"
```

Run the example in a fresh application data directory.

```rust
use akidb_s::Database;
use futures_executor::block_on;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    block_on(async {
        let db = Database::open("ledger.db").await?;
        let setup = db.connect().await?;
        setup.execute_batch(
            "CREATE TABLE accounts (
                id INTEGER PRIMARY KEY,
                balance INTEGER NOT NULL CHECK (balance >= 0)
             );
             INSERT INTO accounts VALUES (1, 100), (2, 50);",
        ).await?;

        let update = "UPDATE accounts SET balance = balance + ?1 WHERE id = ?2";
        db.write_batch([(update, (-15, 1)), (update, (15, 2))], 8).await?;
        db.backup("ledger-backup.db").await?;
        db.export_sqlite("ledger-export.sqlite").await?;

        let export = akidb_s::rusqlite::Connection::open("ledger-export.sqlite")?;
        let balance: i64 = export.query_row(
            "SELECT balance FROM accounts WHERE id = 2", [], |row| row.get(0),
        )?;
        assert_eq!(balance, 65);
        Ok(())
    })
}
```

The default build enables both `bundled` and `turso-preview`. For SQLite
only, use this dependency. `akidb_s::open` returns a `rusqlite::Connection`
and enables WAL on the file.

```toml
[dependencies]
akidb-s = { path = "../akidb/products/akidb-s", default-features = false, features = ["bundled"] }
```

Disable both defaults to use the platform SQLite library. Add
`turso-preview` to use MVCC alongside that library. On macOS, adding
`macos-fullfsync` requests `PRAGMA fullfsync=ON` on both backends. It can
substantially increase commit latency. The default keeps the engines'
normal `synchronous=FULL` behavior. All other platforms ignore this flag.

## Transactions and isolation

Share a `Database` handle among workers. Open a connection per session.
Use trusted local storage, a private directory and one UTF-8 filename
ending in `.db` for each MVCC database. Supply a new path for creation.
An existing file, including a zero-byte placeholder, is reserved and must
already contain a valid MVCC database to reopen. The pinned engine derives the
logical log name by replacing the extension with `db-log`. Keep all live
files together, including `-log`, `-wal` and `-shm` where present.

Use ordinary filesystem paths. Both backends reject `file:` URIs and
hard-linked main files on Unix. Use an absolute path or a `./` prefix
for a literal filename starting with `file:`. MVCC also rejects symlinks to
the main file. If the main file is missing or empty, an existing journal
blocks initialization so the application can recover it first. Nonempty
files shorter than the minimum 512-byte page are rejected. Leave journals
in place and do not move or replace files during use. SQLite retries busy
errors during the initial WAL transition for up to five seconds.

- `write_batch(pairs, max_retries)` takes one INSERT, UPDATE or DELETE per
  `(sql, params)` pair. Use `()` for no parameters. Use
  `akidb_s::turso::IntoParams::into_params` for mixed parameter shapes.
  Supply every parameter. Positional lists extend through the largest
  slot number. Named lists bind each used slot once, with its prefix.
  Repeated placeholders reuse a slot. Bind `Value::Null` explicitly for
  missing data. Batches reject missing or extra values, duplicate bindings
  and non-finite floats before execution. Raw connections retain their
  native binding semantics.
  A successful result contains one driver result per statement. With
  `RETURNING` inspect `rows()`, as the pinned driver can report zero
  `rows_affected()` when it returns rows. An UPDATE
  affecting zero rows still succeeds. Use `with_transaction` when the
  application needs to check preconditions before deciding to commit.
- The batch retries recognized contention only after the previous transaction
  has ended. Each attempt gets a new connection and snapshot. Zero retries
  returns the first failure. The busy timeout applies inside an attempt
  and does not bound total request time. Keep retryable work free of
  external side effects. `is_contention` classifies the pinned driver's
  conflict errors.
- `db.with_transaction(async |tx| { ... }).await` runs the callback once on
  a fresh session. Return `Ok(value)` to commit or a `turso::Error` to
  abort. The method explicitly finishes the transaction even if a deferred
  constraint fails at commit. Keep all statements, cursors and connection
  handles inside the callback. Do not issue transaction control SQL there.
  Cancellation during the callback discards its session. As with any
  interrupted commit, check durable state before retrying if cancellation
  overlaps the commit itself.
- `connect().await?` returns a native Turso connection. Always call
  `commit().await` or `rollback().await` on a manual transaction guard.
  The 0.8.4 driver defers rollback on guard drop. A prepared statement
  can still read or even commit that transaction. Discard the session and
  all its statements if a guard was dropped or an operation failed.
- Native transaction guards, `with_transaction` and `write_batch` use
  `BEGIN CONCURRENT` on schemas without foreign
  keys. Writers may commit changes to adjacent rows. Conflicts can also
  occur on index entries. Retry the entire decision on a fresh snapshot.
- Concurrent mode provides snapshot isolation. Two writers can read the
  same old values and commit changes to different rows, a form of write
  skew. Serialize writers for cross-row rules, for example by having every
  participant use `transaction_with_behavior(TransactionBehavior::Immediate)`.
- When any table declares a foreign key, new sessions and batches use
  `BEGIN IMMEDIATE` for the entire database. This prevents a concurrent
  parent deletion and child insertion from leaving an orphan. Finish schema
  migrations before serving traffic and reconnect workers after a schema
  change. Explicit transaction SQL or changing driver settings can bypass
  these defaults.

## Migration and recovery

| Operation | Result |
| --- | --- |
| `Database::import_sqlite(&source, "new.db").await?` | Imports a committed snapshot of a `rusqlite::Connection`, including committed WAL pages. Returns a new MVCC handle. |
| `db.backup("snapshot.db").await?` | Creates a standalone MVCC file. Restore with `Database::open`. |
| `db.export_sqlite("exchange.sqlite").await?` | Creates a stock SQLite file. The live MVCC database keeps its format. |
| `akidb_s::backup(&source, "snapshot.sqlite")?` | Uses the SQLite online backup API. Restore with `akidb_s::open`. |

Finish statements and transactions on the SQLite source before copying.
SQLite backup and import copy only the `main` database. Temporary tables
and attached databases belong to their respective connections or files.
`Database::open` refuses stock files, including rollback-journal databases.
Use the native `rusqlite::Connection::open` to read a legacy file without
requesting a WAL mode change. Import and export convert private copies.
Stock SQLite snapshots use rollback-journal mode so `sqlite3 -readonly` can
read a single file without WAL sidecars. Snapshots require a fresh
destination with no existing journals. They are
verified, synced and published without overwriting a file. On Unix,
`Error::DirectorySync` means publication succeeded but the parent directory
sync failed. Inspect the published file before retrying. Allow space for
temporary copies. Storage work can block the executor thread.

An abrupt process exit can leave Turso scratch files in the process
temporary directory. The qualification runner gives each crash child a
private temporary directory owned by the parent and checks cleanup on
exit. An application managing child processes can use the same pattern.
Keep scratch cleanup separate from the live database and its journals.

The tested interchange profile covers UTF-8 rowid tables, primary keys,
ordinary and unique indexes, INTEGER, REAL, TEXT, BLOB, NULL,
`application_id`, `user_version` and AUTOINCREMENT counters. Imports reject
non-UTF-8 encodings, virtual tables, generated columns, WITHOUT ROWID,
auto-vacuum, reserved `__turso_internal_` names, foreign-key violations
and malformed, orphaned or duplicate counters. AUTOINCREMENT requires a
table name without dots in this MVCC version. On import the next id must
exceed both the highest surviving key and the SQLite counter. Implicit
rowids can have gaps after a rollback and can differ between engines.
Use an explicit key for application identity. Other dialect
features can fail conversion. Test application schemas, queries and migrations
before adoption. The Rust drivers expose distinct APIs. SQLite extensions,
C ABI compatibility and multiple application processes are outside this
profile.

## Qualification

1. **Engine choice.** Compare stock WAL, SQLite BEGIN CONCURRENT, HC-tree
   and Turso at FULL synchronization. Record adjacent-key and same-key
   outcomes, read dependencies, rollback, recovery, backups and workloads.
   [Results and reproduction commands](QUALIFICATION.md) are available.
2. **Rust preview.** Exercise the library through concurrent transfers,
   forced writer conflicts, backup races, migration, stock SQLite tools
   and process-kill recovery. The Mac CI job exercises all eight Cargo
   feature combinations and saves a JSON receipt.
3. **Release gates.** Qualify representative application schemas, large
   databases, storage failure modes, physical power loss and each release
   OS and hardware target. Cross-process access requires a
   separate locking and recovery evaluation.

Run from the repository root.

```sh
manifest=products/akidb-s/Cargo.toml
cargo test --locked --manifest-path "$manifest"
cargo test --locked --manifest-path "$manifest" --all-features
cargo test --locked --manifest-path "$manifest" --no-default-features --features bundled
cargo run --release --locked --manifest-path "$manifest" --example qualification -- turso probe
cargo run --release --locked --manifest-path "$manifest" --example qualification -- turso recover
# Native Apple Silicon release checks
python3 products/akidb-s/scripts/qualify-macos.py
```
