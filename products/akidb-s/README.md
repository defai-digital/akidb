# AkiDB-S

**0.2.1 Rust preview · AkiDB v2.2.1.** AkiDB-S embeds transactional SQL in
one application process. Open multiple connections to a local file.
No database service or cloud account is required.

This release adds Windows x64 builds for both backends, fixes WAL selection
through NTFS short names and handles long snapshot paths and apostrophes.
It also fixes reopening a database after an [interrupted checkpoint](#interrupted-checkpoints).
See [platform coverage and downloads](#platform-coverage).

Physical power loss, shared network storage, and writers in
separate processes remain outside the tested scope. Keep a verified
backup of important data.

## Choose a backend

| Choose | Use it when | Writer behavior | Stock `sqlite3` |
| --- | --- | --- | --- |
| `Database::open` | Multiple sessions update independent rows | Turso 0.8.4 MVCC. On schemas with foreign keys, new guards and batches serialize writers by default. | Use `export_sqlite` to produce a separate SQLite file. |
| `akidb_s::open` | Existing SQLite applications and tools must open the working file | Stock SQLite WAL with one active writer | Opens the working database and backups directly. |

Both paths enable foreign keys, `synchronous=FULL`, and a five-second busy
timeout. Use [import and export](#migration-and-recovery) to move between
the two formats. The [engine evaluation](QUALIFICATION.md) compares
isolation, recovery, and throughput.

## Install and run

Download the [0.2.1 Rust source](https://github.com/defai-digital/akidb/releases/download/v2.2.1/akidb-s-0.2.1-source.tar.gz)
or use `products/akidb-s/` from [AkiDB v2.2.1](https://github.com/defai-digital/akidb/releases/tag/v2.2.1).
Verify the [source checksum](https://github.com/defai-digital/akidb/releases/download/v2.2.1/akidb-s-0.2.1-source.tar.gz.sha256) before extracting the archive.
Building the default profile requires Rust, a C compiler, and libclang.
Run `cargo test --locked` in the directory containing the package's
`Cargo.toml`.

The examples use a Cargo path dependency and assume your app and the
`akidb` checkout are sibling directories. For the standalone archive,
use the extracted directory as the path, such as `../akidb-s-0.2.1`.

### Platform coverage

| System | Build and test coverage | Diagnostics |
| --- | --- | --- |
| Windows x64 | MSVC with bundled SQLite alone and with Turso MVCC. [Windows 11 guide and results](WINDOWS.md). | [Windows ZIP](https://github.com/defai-digital/akidb/releases/download/v2.2.1/akidb-s-0.2.1-windows-x64.zip) · [SHA-256](https://github.com/defai-digital/akidb/releases/download/v2.2.1/akidb-s-0.2.1-windows-x64.zip.sha256) |
| Apple Silicon, macOS 26+ | Both engines, system and bundled SQLite, and optional `macos-fullfsync`. [APFS results](MACOS.md). | [macOS ZIP](https://github.com/defai-digital/akidb/releases/download/v2.2.1/akidb-s-0.2.1-macos-arm64.zip) · [SHA-256](https://github.com/defai-digital/akidb/releases/download/v2.2.1/akidb-s-0.2.1-macos-arm64.zip.sha256) |
| Ubuntu 24.04 AMD64 | Bundled SQLite with and without Turso MVCC. Both engines run isolation, backup, recovery and workload checks. | [Linux ZIP](https://github.com/defai-digital/akidb/releases/download/v2.2.1/akidb-s-0.2.1-linux-amd64.zip) · [SHA-256](https://github.com/defai-digital/akidb/releases/download/v2.2.1/akidb-s-0.2.1-linux-amd64.zip.sha256) |

Each ZIP contains a prebuilt diagnostic utility, `RUN.md`, a license,
checksums and `qualification.json` for that binary. Put stock `sqlite3`
on your search path and follow `RUN.md` to run the probes on disposable
databases. The checks forcibly stop their own child processes during
recovery testing. Use the source package above to link the library.

The Windows binary is unsigned. The Apple Silicon binary has an ad hoc
signature and no Apple notarization. Where local policy limits execution,
use a source build in an approved development environment.

Additional Ubuntu 24.04.5 checks on the [pre-release code](https://github.com/defai-digital/akidb/commit/038640946ea876642eb082e74a9ecc404d23a21e)
used an ARM64 virtual machine and an AMD64 machine under QEMU. Each
passed 51 dual-engine and 22 SQLite-only tests in both debug and release
builds, plus all four recovery phases per engine. The Linux ZIP targets AMD64.

On Windows, install Rust for MSVC, Visual Studio C++ build tools and a
Windows SDK. Install libclang for the default build. For SQLite alone,
use `cargo test --locked --release --no-default-features --features bundled`.
Store data and backups in private local directories with appropriate ACLs.

### Concurrent writes with Turso

The default build enables `bundled` and `turso-preview`. The example uses
`futures-executor` to drive the async API. It transfers 15 between two
accounts, takes a native backup, and reads the exported balance with SQLite.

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

### Direct SQLite access

For SQLite only, use this dependency. `akidb_s::open` returns a
`rusqlite::Connection` and enables WAL on the file.

```toml
[dependencies]
akidb-s = { path = "../akidb/products/akidb-s", default-features = false, features = ["bundled"] }
```

Run in a fresh directory. The example writes a row and reads it back
from a standalone backup.

```rust
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let db = akidb_s::open("notes.sqlite")?;
    db.execute("CREATE TABLE notes (body TEXT NOT NULL)", [])?;
    db.execute("INSERT INTO notes VALUES (?1)", ["hello"])?;
    akidb_s::backup(&db, "notes-backup.sqlite")?;

    let backup = akidb_s::rusqlite::Connection::open("notes-backup.sqlite")?;
    let body: String = backup.query_row("SELECT body FROM notes", [], |row| row.get(0))?;
    assert_eq!(body, "hello");
    Ok(())
}
```

### Build options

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
hard-linked main files on Unix and Windows. On Unix, use an absolute path
or a `./` prefix for a literal filename starting with `file:`. On Windows,
both engines resolve the database filename before opening it so that an
NTFS short name cannot create a second WAL. Use ordinary Windows filenames
without alternate streams or trailing spaces or dots. UNC and device
paths are rejected. MVCC also rejects symlinks to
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

### Interrupted checkpoints

If an application stops during a Turso checkpoint, keep the main file,
`-log` and `-wal` together. Do not delete a journal, even if it is empty.
With the application stopped, preserve a copy of the entire directory.
Reopen the original path with `Database::open` in 0.2.1 or later.

Turso 0.8.4 can report a missing logical log header if the process stops
after it empties the logical log but before it clears the WAL. For this
specific error, AkiDB-S checks that the logical log exists and is empty,
the WAL contains one complete checkpoint, and every page image already
matches the main file. Only then does Turso complete recovery. An absent
log, a torn header or a page mismatch cannot trigger this fallback. If
opening still fails, preserve the files and restore a verified backup to
a new path.

The library serializes native database opens in the process to isolate
the temporary recovery handle. Connections and transactions on an open
database keep their normal concurrency. The [macOS report](MACOS.md#interrupted-checkpoint-regression)
describes the original failure and the regression tests.

## Qualification

The [macOS](MACOS.md) and [Windows](WINDOWS.md) records cover SQL behavior,
transaction conflicts, backup races, migration, and recovery during commits
and checkpoints.
The [engine comparison](QUALIFICATION.md) explains the choice of
Turso MVCC and SQLite WAL. SQLite BEGIN CONCURRENT and HC-tree are
comparison builds only.

This package has its own Cargo workspace and lockfile. Start in
`products/akidb-s/` or the extracted `akidb-s-0.2.1/` directory with
`sqlite3` on the search path. Each probe records the stock tool's
result in JSON. For Turso, the expected
`stock_sqlite_tool.status` is `failed` on a native file, and
`backup_restore.sqlite_export.status` must be `pass`. CI checks these
fields separately from the probe's exit status.

```sh
cargo test --locked
cargo test --locked --all-features
cargo test --locked --no-default-features --features bundled
for engine in sqlite turso; do
  cargo run --release --locked --example qualification -- "$engine" probe
  cargo run --release --locked --example qualification -- "$engine" recover committed
done
# Native Apple Silicon release checks
python3 scripts/qualify-macos.py --cycles 3
```

The recovery harness forcibly terminates a child process using a temporary
database. It uses `SIGKILL` on Unix and `TerminateProcess` on Windows.
Bare `recover` selects `pending`, with a transaction open.
`recover commit` watches a commit in progress, `recover committed` waits
for its acknowledgement, and `recover checkpoint` watches the main file
grow. The Apple Silicon job checks all four phases across eight builds
and saves a JSON receipt. [Reproduce the extended runs](MACOS.md#reproduce)
before relying on a new hardware or storage configuration.
