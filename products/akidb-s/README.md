# AkiDB-S

**0.1.0 Rust preview · 2026-12-13.** AkiDB-S embeds transactional SQL in
one application process. Open multiple connections to a local file.
No database service or cloud account is required.

The v2.1.0 source passed [functional qualification on Apple Silicon](MACOS.md)
on macOS 26.7.3 (virtual M1) and 27.2.1 (M5 Max). The two local APFS
case-mode runs covered all eight feature combinations and 1,440 forced
exits. All 92,880 acknowledged commits survived across those two runs.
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

Use the [standalone source archive](https://github.com/defai-digital/akidb/releases/download/v2.1.0/akidb-s-0.1.0-source.tar.gz)
or the `products/akidb-s` directory from [AkiDB v2.1.0](https://github.com/defai-digital/akidb/releases/tag/v2.1.0).
Building the default profile requires Rust, a C compiler, and libclang.
Run `cargo test --locked` in the directory containing the package's
`Cargo.toml`.

The examples use a Cargo path dependency and assume your app and the
`akidb` checkout are sibling directories. For the standalone archive,
use the extracted directory as the path, such as `../akidb-s-0.1.0`.

The separate [macOS qualification kit](MACOS.md#ci-and-distribution-builds)
contains an arm64 test utility and the four result files. Use it to
inspect or repeat recovery checks on disposable data.

### Platform coverage

| Platform | Build covered by CI |
| --- | --- |
| macOS 26 Apple Silicon | SQLite WAL and Turso MVCC. The macOS suite also exercises system SQLite and the optional `macos-fullfsync` feature. |
| Ubuntu 24.04 AMD64 | SQLite WAL and Turso MVCC. |
| Windows x64 | The Windows workflow exercises bundled SQLite WAL with the MSVC toolchain. See the workflow result for the source revision you are using. |

The Windows workflow applies to source revisions that include it. The
released v2.1.0 archives and historical macOS receipts cover the earlier
release. Windows Turso MVCC has no qualification in this workflow.

On Windows, install the Rust MSVC toolchain and the Visual Studio C++
build tools with a Windows SDK. Use the bundled SQLite profile from the
package directory.

```powershell
cargo test --locked --release --target x86_64-pc-windows-msvc --no-default-features --features bundled
cargo build --locked --release --target x86_64-pc-windows-msvc --no-default-features --features bundled --example qualification
python scripts/qualify-windows.py --binary target/x86_64-pc-windows-msvc/release/examples/qualification.exe --sqlite3 (Get-Command sqlite3.exe).Source --output windows-qualification.json
```

The last command requires Python 3.9 or later and stock `sqlite3.exe` on
`PATH`. It checks both the live WAL database and the standalone backup,
uses disposable local databases, and writes a new JSON receipt. Use private
directories on a local disk with appropriate Windows ACLs for application
data and backups.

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
or a `./` prefix for a literal filename starting with `file:`. Windows
SQLite resolves local paths before opening, so different spellings of the
same file use its WAL and shared-memory files. Use ordinary Windows
filenames without alternate streams or trailing spaces or dots. The
Windows SQLite path checks reject UNC and device paths. MVCC also rejects symlinks to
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

The [macOS record](MACOS.md) covers SQL behavior, transaction conflicts,
backup races, migration, and recovery during commits and checkpoints.
The [engine comparison](QUALIFICATION.md) explains the choice of
Turso MVCC and SQLite WAL. SQLite BEGIN CONCURRENT and HC-tree are
comparison builds only.

This package has its own Cargo workspace and lockfile. Start in
`products/akidb-s/` or the extracted `akidb-s-0.1.0/` directory with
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

The recovery harness sends `SIGKILL` to its own child using a temporary
database. Bare `recover` selects `pending`, with a transaction open.
`recover commit` watches a commit in progress, `recover committed` waits
for its acknowledgement, and `recover checkpoint` watches the main file
grow. The Apple Silicon job checks all four phases across eight builds
and saves a JSON receipt. [Reproduce the extended runs](MACOS.md#reproduce)
before relying on a new hardware or storage configuration.
