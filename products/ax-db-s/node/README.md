# AX DB-S Node.js binding

Status: **preview**. This N-API binding exposes the managed Turso MVCC
`Database` API of AX DB-S to Node.js 26+ (including Electron with Node.js 26+). It is outside
the qualified AX DB-S 1.0 profile. The native dependency enables `mvcc`
explicitly. Like the Rust library, use one process per
database file and do not mix it with other writers. For cross-row rules,
open the database with `writePolicy: 'immediate'` on every participating
writer. See the [engine selection decision](../../../docs/adr/0005-ax-db-s-engine-selection.md).

## Build

`npm run build` runs `cargo build --release --locked` in this directory and
copies the resulting library to `ax-db-s.<platform>-<arch>.node`. Building
needs Rust, a C compiler and libclang, the same prerequisites as the core
crate. Extra arguments are passed to Cargo, for example
`npm run build -- --features macos-fullfsync`.

Rebuild the native module when updating the JavaScript package. The private
`native.js` adapter and the compiled addon must come from the same revision.
Use the package entry point for the supported API. Run `npm test` after the
build to check handle validation, transactions and shutdown.

## Example

```js
const { Database, isContention } = require('ax-db-s');

async function main() {
  const db = await Database.open('ledger.db');
  const setup = await db.connect();
  await setup.executeBatch(`
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, balance INTEGER NOT NULL CHECK (balance >= 0));
    INSERT INTO accounts VALUES (1, 100), (2, 50);
  `);
  await setup.close();

  await db.transaction(async (tx) => {
    await tx.execute('UPDATE accounts SET balance = balance - 15 WHERE id = ?1', [1]);
    await tx.execute('UPDATE accounts SET balance = balance + 15 WHERE id = ?1', [2]);
  }, { immediate: true });

  const session = await db.connect();
  console.log(await session.query('SELECT balance FROM accounts WHERE id = ?', [2])); // [{ balance: 65 }]
  await session.close();
  await db.close();
}

main().catch((error) => {
  console.error(error.code, error.message, isContention(error));
  process.exitCode = 1;
});
```

## API

| API | Description |
| --- | --- |
| `Database.open(path, options?)` | Create or reopen an MVCC `.db` file. `options`: `{ create?: true, writePolicy?: 'automatic' \| 'immediate', bigint?: false }`. |
| `Database.open(path, { create: false })` | Reopen an existing database; a missing file rejects. |
| `Database.importSqlite(source, destination, options?)` | Import a committed SQLite snapshot into a new MVCC `.db`. |
| `Database.verifyBackup(path)` | Verify an offline MVCC backup on a private copy. |
| `Database.restore(source, destination)` | Restore a verified offline backup to a fresh `.db` path. |
| `db.connect(options?)` | Open a session (`busyTimeoutMs`, `bigint`). |
| `db.transaction(run, options?)` | Run `run(tx)` on a fresh session; commit on resolve, roll back on throw. |
| `db.writeBatch(statements, options?)` | Run parameterized INSERT/UPDATE/DELETE statements atomically. `maxRetries` is an integer 0..255 (default 0). |
| `db.backup(destination)` | Write a standalone MVCC backup. |
| `db.exportSqlite(destination)` | Write a stock SQLite snapshot. |
| `db.close()` | Close sessions, wait for pending native database operations, and release the handle. Idempotent. |
| `session.execute(sql, params?)` | Run one write statement; resolves to rows changed. |
| `session.query(sql, params?, options?)` | Return rows as objects keyed by column name. |
| `session.queryArrays(sql, params?, options?)` | Return `{ columns, rows }`; use when columns repeat. |
| `session.executeBatch(sql)` | Run a parameter-free multi-statement script atomically. |
| `session.transaction(run, options?)` | Begin a transaction guard; `options.immediate` reserves the writer, `options.bigint` reads integers as `bigint`. |
| `session.setBusyTimeout(ms)` | Change the busy timeout for this session. |
| `session.close()` | Close the session, discarding any active transaction. |
| `isContention(error)` | True only for `AKIDB_S_CONTENTION`. |

Closing a database rejects new operations and discards active session
transactions. Previously submitted batches and snapshots settle with their
own results before the handle closes. A connection still opening releases
its session and rejects with `AKIDB_S_CLOSED`.

`query` rejects with `AKIDB_S_DUPLICATE_COLUMNS` if two result columns share a
name; alias the columns or use `queryArrays`. `execute` rejects SELECT and
`RETURNING`; `query` rejects
plain writes. Transaction-control SQL, savepoints, pragma assignments and
multiple statements in `execute`/`query` are rejected by the managed layer.

`Database.importSqlite` opens the source read-only and does not modify it.
A file that a crashed program left in the middle of a transaction needs
recovery, which is a write, so importing it rejects with `AKIDB_S_SQLITE`.
Open it once with SQLite first. On Windows pass a local path.

## Value mapping

| JavaScript parameter | SQL |
| --- | --- |
| `null` | NULL |
| `boolean` | INTEGER 0 or 1 |
| `number` integral and `Number.isSafeInteger` | INTEGER |
| `number` other finite value | REAL |
| `bigint` within signed 64-bit range | INTEGER |
| `string` | TEXT |
| `Uint8Array` / `Buffer` | BLOB (copied) |

Parameters are a positional array (`?`, `?N`) or a plain object whose keys
are the SQL parameter names with their prefix (`:id`, `@id`, `$id`).
`undefined`, `NaN`, `±Infinity`, out-of-range bigints, detached or
out-of-bounds byte views and unsupported types reject with a `TypeError`
whose `code` is `AKIDB_S_INVALID_ARGUMENT`.

SQL results map NULL to `null`, REAL to `number`, TEXT to `string` and BLOB
to `Buffer`. INTEGER maps to `number` by default; if any integer cell is
outside the safe integer range the whole call rejects with
`AKIDB_S_INTEGER_RANGE`. For a write with `RETURNING` that error happens
after the write has already committed. Pass `bigint: true` to a database,
session, transaction or query (or `writeBatch`) to read every INTEGER as a
`bigint` and `lastInsertRowid` as a `bigint`; a `lastInsertRowid` outside the
safe integer range is always a `bigint`, even without `bigint: true`.

## Errors

An engine failure rejects with an `AkidbSError` extending `Error`, with
`code`, a message and, for a failed batch statement, `statementIndex`. Codes: `AKIDB_S_CONTENTION`, `AKIDB_S_MISUSE`,
`AKIDB_S_CONSTRAINT`, `AKIDB_S_CORRUPT`, `AKIDB_S_IO`, `AKIDB_S_ERROR`,
`AKIDB_S_SQLITE`, `AKIDB_S_SNAPSHOT_BUSY`, `AKIDB_S_UNSUPPORTED`,
`AKIDB_S_VERIFICATION`, `AKIDB_S_DIRECTORY_SYNC`, `AKIDB_S_ROLLBACK_FAILED`,
`AKIDB_S_CLOSED`, `AKIDB_S_INTEGER_RANGE`, `AKIDB_S_DUPLICATE_COLUMNS`,
`AKIDB_S_INVALID_ARGUMENT` and `AKIDB_S_PANIC`. `AKIDB_S_INTEGER_RANGE` and
`AKIDB_S_DUPLICATE_COLUMNS` are raised after the statement has run, so a write
with `RETURNING` outside a transaction is already committed; inside a
transaction the callback's rejection rolls it back. Argument validation errors
are `TypeError` with code `AKIDB_S_INVALID_ARGUMENT` and are always rejected
promises, never thrown synchronously.

## Transaction rules

`transaction(run)` begins, calls `run(tx)` once, commits if it resolves and
rolls back if it throws or rejects, rethrowing the original error. A failed
rollback throws `AKIDB_S_ROLLBACK_FAILED` with the original error as
`cause`.

Statements still running when the callback returns are awaited. If a
statement failed and your code never looked at its promise (no `await`,
`then` or `catch`), the transaction is rolled back and rejects with that
error. A failure you handle leaves the transaction usable.

A failed commit rejects with the commit error. The wrapper sends no rollback
of its own: the engine rolls back where it still can, and reports
`AKIDB_S_ROLLBACK_FAILED` if that fails. After a failed commit the engine may
have discarded the session. Its next call then rejects with `AKIDB_S_MISUSE`
("session discarded, reconnect"): close it and connect again.

While a transaction is active, direct calls on the session (`execute`,
`query`, `executeBatch`, `transaction`, `setBusyTimeout`) reject with
`AKIDB_S_MISUSE`; calls on `tx` after it finished also reject with
`AKIDB_S_MISUSE`. Closing a session during a transaction is allowed and
discards the transaction. `Database.transaction` opens a fresh session and
always closes it.

## Limits

* Results are fully buffered; there is no streaming cursor.
* There is no query cancellation or query timeout besides the busy timeout.
* Integral numbers bind as INTEGER; use `CAST(? AS REAL)` for float
  arithmetic on integer inputs.
* One thread per open session; engine work runs off the JavaScript thread.
  Close every session, or close the database, which closes them.
* Calls on one session run in the order they were made. Use one session per
  concurrent task.
* On `AKIDB_S_CONTENTION`, run the whole transaction again with
  `db.transaction`, which uses a fresh session each time. `writeBatch` does
  this itself up to `maxRetries` times. Batches can wait for other writers
  on the same file before connecting. This includes automatic batches on
  foreign-key schemas and retry-enabled batches during write-write conflicts.
  The queue wait can add up to five seconds per attempt before the engine
  applies its own busy timeout.
* Not an analytic engine.
* The stock-SQLite backend (`ax_db_s::open`) and `connect_native` are not
  exposed.
