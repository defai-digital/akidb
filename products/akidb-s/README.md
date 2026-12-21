# AkiDB-S

**1.2.1 Rust library** · [Support scope and qualification](GA.md) · [Upgrade from 0.3.0](#upgrading-from-030)

Embed transactional SQL in a Rust application. Run multiple connections
in one process against private local storage. The live file does not need
a server or a cloud account. Start with SQLite WAL for general-purpose task
and application state. Select managed Turso MVCC explicitly for workloads
that benefit from concurrent transactions on independent rows.

![AkiDB-S architecture. The Rust application, or a preview Node.js binding, embeds the AkiDB-S library. That library opens one engine for the file: SQLite WAL through akidb_s::open, or Turso MVCC through Database::open. Live writes stay in that process. The library does not call AkiDB-R or AkiDB-A. Registered snapshot reads reuse one pinned copy.](../../docs/images/akidb-s-architecture.svg)

In 1.0, applications can require an existing database at startup, reserve
the writer for cross-row decisions and restore a verified backup to a new
path. Managed migrations exclude active operations. Foreign keys still
serialize managed writers. Measure [validation costs](QUALIFICATION.md#managed-foreign-keys-in-040-dev1)
on your own schema.

The [AkiDB v2.6.3 release](https://github.com/defai-digital/akidb/releases/tag/v2.6.3)
contains the [AkiDB-S 1.2.1 Rust source](https://github.com/defai-digital/akidb/releases/download/v2.6.3/akidb-s-1.2.1-source.tar.gz)
and its [SHA-256 checksum](https://github.com/defai-digital/akidb/releases/download/v2.6.3/akidb-s-1.2.1-source.tar.gz.sha256).
Use the [native diagnostic utilities](#platform-coverage) to test a machine.

Keep verified backups. Physical power interruption, shared storage and
simultaneous MVCC access by separate processes remain outside the
qualification scope.

Build the optional [operator CLI and snapshot services](../../docs/development/product-interfaces.md#akidb-s) with the `interfaces` feature to verify backups or expose registered snapshot reads through CLI, MCP, and gRPC. Those reads reuse one read-only connection on a pinned copy. A later call can see Busy while a cancelled reader stops.

## Using SQL for agent state

An application can store a task, its resumable state and an audit record in
the same transaction. Give each worker its own connection or session. For a claim, update
the task only if its state and revision still match. Check that exactly one
row changed before recording the claim. For SQLite, reserve the writer with
`transaction_with_behavior(TransactionBehavior::Immediate)` before reading
any cross-row rule. Keep write transactions short and consider a shared
application-side writer lock under contention. See the [claim regression](tests/embedded.rs)
and [isolation guidance](#transactions-and-isolation).

The host schedules workers and defines the application checkpoint. A database
checkpoint persists engine state. It cannot tell you whether a tool call
succeeded. Save a stable operation ID before making the call outside the
transaction. Reconcile unknown outcomes with the destination before retrying,
including after restoring an older backup. The library provides no agent
scheduler or automatic synchronization with retrieval and analytics.

## Task protocol preview

`akidb_s::tasks` is a preview module for the SQLite WAL slice of
[ADR-0001](../../docs/adr/0001-agentic-data-platform.md). It installs task,
append-only event, operation and pending delivery tables, then provides
leased claims, fenced transitions with operation deduplication, pending
delivery lookup and idempotent delivery acknowledgements. All writes use an
immediate transaction and are scoped by `workspace_id`.

`transition` returns one of five outcomes:

- `Committed`: the transition was written.
- `Stale`: the conditional update matched no row, because the revision,
  run, lease owner, lease version or lease expiry no longer matches.
- `AlreadyCommitted`: a retry after a lost acknowledgement. The same
  operation ID, event and deliveries were already recorded for this task.
- `ConflictingOperation`: the operation ID is already recorded for another
  task, or with a different event or deliveries.
- `RecoveryPending`: the task database and the external recovery control
  record different generations, or the task database write epoch is below the
  control's observed epoch, so nothing was written. Begin and finish a new
  recovery before retrying.

Every outcome other than `Committed` writes nothing. `record_attempt` changes
only pending deliveries. Lease durations must be positive, and a nonpositive
delivery limit returns no rows.

`dispatch` reads pending deliveries and calls a sender callback outside any
transaction. Before each send it checks the pause state and counts the
attempt in one transaction, so a pause committed earlier stops the send; a
send already under way can still finish. `Delivered` marks a delivery
delivered, `Retry` leaves it pending and `Uncertain` blocks it for review.
The report counts what was recorded, so a delivery another connection
blocked during its send counts as blocked. The destination must enforce the
operation ID as an idempotency key, because a crash between sending and
acknowledging sends again.

Two separate pauses stop dispatch for one workspace. `pause_deliveries` and
`resume_deliveries` set and clear the operator pause. `RecoveryControl`
wraps a separate SQLite file kept outside the task database and its backups;
open it with `RecoveryControl::open`. The file must not sit inside a
directory that is backed up or restored with the task database, and must not
be the task database itself: `open` refuses a file that already contains
the `akidb_tasks` table, and `install` refuses a database that already
contains `akidb_recovery_control`, so the creation order does not matter.
`claim`, `renew` and `transition` take the control store and check staleness
inside their immediate transactions. If the task database and external
generations differ, or the task database write epoch is below the control's
observed epoch, as after restoring an older backup or while a recovery has
advanced the control but not yet the task database, they write nothing:
`claim` and `renew` return `None` and `transition` returns
`RecoveryPending`. An operator pause or an active recovery whose generations
and epochs match does not block them, because recovery has already fenced the
old leases. This external generation fencing covers only the SQLite WAL API;
`tasks::mvcc` keeps its recovery generation in the database.

The task database keeps a per-workspace write epoch, incremented on every
successful `claim` and every committed `transition`. Before each send,
`dispatch` records the current database epoch in the control file as
`observed_epoch` when it is larger than the recorded value, committing the
control update before the attempt commits. A restore that loses state a
destination has already been sent is therefore detected even when the recovery
generations still match. The check is conservative: the recorded epoch covers
every claim and transition committed before the send, including ones that no
delivery carried, so restoring a backup that lacks any of them also needs a
recovery. A restore that loses only writes made after the last send keeps its
restored leases authoritative, as
[ADR-0001](../../docs/adr/0001-agentic-data-platform.md) allows.

`begin_recovery` first advances the external generation and marks recovery
active in that file, then records that generation in the task database,
starts the recovery pause, fences every held lease by clearing its owner and
expiry and incrementing its lease version, and raises the database write
epoch to at least the control's observed epoch. The task database write
applies the generation only when it is strictly greater than the stored
generation; overlapping begins that would store an older generation roll
back without fencing and return an error, while the control file keeps the
newest generation. If the task database write fails, the external control
stays active so dispatch remains blocked. `resume_deliveries` cannot end a
recovery. `finish_recovery` clears the database `recovery_active` and then
the external active flag only when the external generation matches the
expected generation, the task database records the same generation, and no
delivery in the workspace is blocked; `resolve_blocked_delivery` resolves a
blocked delivery as `Delivered` or `Retry` once its destination has
answered. It leaves any operator pause in place and is retry-safe if a crash happened
between those two writes. Dispatch stays paused while either pause is
active, the external control is active, or the database is stale against the
control; a stale database also sets `stale_generation` in the dispatch
report, meaning the task database is older than the control (restored),
because the generations differ or the database epoch is below the observed
epoch. `recovery_manifest` reports both generations, the observed and
database write epochs, the external active state, the pauses, the table
counts and the pending, blocked and delivered counts per destination for one
workspace from a single task database read transaction; destinations are
sorted by name, with one entry for each destination that has any delivery
row in the workspace. After restoring an older task database backup, dispatch
stays paused and fenced workers cannot claim, renew or transition until a new
`begin_recovery` and matching `finish_recovery` record the current external
generation and clear epoch staleness in the restored database. This external
generation store implements the restore rule from
[ADR-0006](../../docs/adr/0006-cross-component-task-sdk.md).

This preview is outside the 1.0 support contract until it is qualified, and
its API may change in 1.x minor releases. The delivery dispatcher, pause
control and recovery fence are SQLite WAL only; `tasks::mvcc` covers the task
transitions and delivery records. The cross-component SDK and a recovery
manifest spanning AkiDB-R and AkiDB-A are not included yet.

```rust
use akidb_s::tasks::{self, Delivery, Transition};

fn step(db: &str) -> tasks::Result<()> {
    let mut conn = akidb_s::open(db)?;
    tasks::install(&conn)?;
    let control = tasks::RecoveryControl::open("recovery-control.db")?;
    tasks::create_task(&mut conn, "workspace-1", "task-1", "run-1", "queued")?;

    if let Some(lease) =
        tasks::claim(&mut conn, &control, "workspace-1", "task-1", "worker-1", 1_000, 30_000)?
    {
        tasks::transition(
            &mut conn,
            &control,
            &lease,
            &Transition {
                attempt_id: "attempt-1".into(),
                operation_id: "op-1".into(),
                expected_revision: lease.revision,
                new_state: "running".into(),
                checkpoint: Some("step-1".into()),
                event_id: "evt-1".into(),
                sequence: 1,
                kind: "started".into(),
                payload: "{}".into(),
                deliveries: vec![Delivery {
                    destination: "retrieval".into(),
                    payload: "{}".into(),
                }],
            },
            1_001,
        )?;
    }
    Ok(())
}
```

With the `mvcc` feature, `akidb_s::tasks::mvcc` provides the same schema,
outcomes and operations asynchronously over a managed `Database`. Every
function that reads and then writes runs in `with_immediate_transaction`, so
the MVCC functions reserve the writer on every decision path. A host rule that
spans several tasks, such as one running task per workspace, must make its
own read and write inside `with_immediate_transaction` as well. Contention
errors are returned rather than retried, so the caller retries the whole
decision with a fresh snapshot. The dispatcher, pause control and recovery
fence below are SQLite WAL only.

```rust
use akidb_s::{
    tasks::{mvcc, Delivery, Transition},
    turso, Database,
};

async fn step(db: &Database) -> turso::Result<()> {
    mvcc::install(db).await?;
    mvcc::create_task(db, "workspace-1", "task-1", "run-1", "queued").await?;

    if let Some(lease) =
        mvcc::claim(db, "workspace-1", "task-1", "worker-1", 1_000, 30_000).await?
    {
        mvcc::transition(
            db,
            &lease,
            &Transition {
                attempt_id: "attempt-1".into(),
                operation_id: "op-1".into(),
                expected_revision: lease.revision,
                new_state: "running".into(),
                checkpoint: Some("step-1".into()),
                event_id: "evt-1".into(),
                sequence: 1,
                kind: "started".into(),
                payload: "{}".into(),
                deliveries: vec![Delivery {
                    destination: "retrieval".into(),
                    payload: "{}".into(),
                }],
            },
            1_001,
        )
        .await?;
    }
    Ok(())
}
```

## Choose a backend

| Choose | Use it when | Writer behavior | Stock `sqlite3` |
| --- | --- | --- | --- |
| `akidb_s::open` | Start here for task state, relational schemas, cross-row rules, existing SQLite files and standard SQLite tools | Stock SQLite WAL with one active writer | Opens the working database and backups directly. |
| `Database::open` | Use when measurements justify concurrent managed writes to independent rows, without main-schema foreign keys or cross-row invariants | Turso 0.8.4 MVCC with snapshot isolation. Foreign keys and immediate policy serialize managed writers. | Use `export_sqlite` to produce a separate SQLite file. |

Both paths enable foreign keys, `synchronous=FULL`, and a five-second busy
timeout. For new SQLite consumers, select the bundled SQLite feature without
Cargo default features. Enable `mvcc` explicitly for managed Turso consumers.
The 1.x default features continue to include both for existing callers.

Make the engine choice when provisioning the database. Reopen with the same
API. Use [import and export](#migration-and-recovery) to migrate a committed
snapshot to a fresh file and retain a verified backup for rollback. The
file formats require different recovery procedures. See the
[engine selection decision](../../docs/adr/0005-akidb-s-engine-selection.md)
and [application-level comparison](QUALIFICATION.md#application-path-engine-comparison)
before selecting MVCC.

## Install and run

Build the 1.2.1 source in `products/akidb-s/` with Rust 1.100.1, the version
pinned in the repository's `rust-toolchain.toml`, and a C compiler. MVCC
also requires libclang. From that directory run
`cargo test --locked --no-default-features --features bundled` for SQLite.
Run `cargo test --locked` for the full 1.x library.
The SQL package has its own Cargo workspace. Use a path dependency from
the application and commit the application's lockfile. The examples
assume that the app and the `akidb` checkout are sibling directories.
When using an extracted source archive, point the dependency at its
directory instead.

For the earlier release, download the [0.3.0 Rust source](https://github.com/defai-digital/akidb/releases/download/v2.3.0/akidb-s-0.3.0-source.tar.gz),
verify its [checksum](https://github.com/defai-digital/akidb/releases/download/v2.3.0/akidb-s-0.3.0-source.tar.gz.sha256)
and follow the [0.3.0 instructions](https://github.com/defai-digital/akidb/blob/v2.3.0/products/akidb-s/README.md).

### Platform coverage

The table lists the **1.2.1 downloads**. See the
[verification record and remaining checks](GA.md#platform-evidence) and
run the [qualification commands](#qualification) on your deployment target.

| System | Build and test coverage | Diagnostics |
| --- | --- | --- |
| Windows x64 | MSVC with bundled SQLite alone and with Turso MVCC. [Windows 11 guide and results](WINDOWS.md). | [Windows ZIP](https://github.com/defai-digital/akidb/releases/download/v2.6.3/akidb-s-1.2.1-windows-x64.zip) · [SHA-256](https://github.com/defai-digital/akidb/releases/download/v2.6.3/akidb-s-1.2.1-windows-x64.zip.sha256) |
| Apple Silicon, macOS 26+ | Both engines, system and bundled SQLite, and optional `macos-fullfsync`. [APFS results](MACOS.md). | [macOS ZIP](https://github.com/defai-digital/akidb/releases/download/v2.6.3/akidb-s-1.2.1-macos-arm64.zip) · [SHA-256](https://github.com/defai-digital/akidb/releases/download/v2.6.3/akidb-s-1.2.1-macos-arm64.zip.sha256) |
| Ubuntu 24.04 AMD64 | Bundled SQLite with and without Turso MVCC. Both engines run isolation, backup, recovery and workload checks. | [Linux ZIP](https://github.com/defai-digital/akidb/releases/download/v2.6.3/akidb-s-1.2.1-linux-amd64.zip) · [SHA-256](https://github.com/defai-digital/akidb/releases/download/v2.6.3/akidb-s-1.2.1-linux-amd64.zip.sha256) |

Each ZIP contains a prebuilt diagnostic utility, `RUN.md`, a license,
checksums and `qualification.json` for that binary. Put stock `sqlite3`
on your search path and follow `RUN.md` to run the probes on disposable
databases. The checks forcibly stop their own child processes during
recovery testing. Use the source package above to link the library.

The Windows binary is unsigned. The Apple Silicon binary has an ad hoc
signature and no Apple notarization. Where local policy limits execution,
use a source build in an approved development environment.

The 1.2.1 source targets Ubuntu 24.04 AMD64. Install `build-essential`,
`clang`, `libclang-dev` and `sqlite3` for the default build and probes.

On Windows, install Rust for MSVC, Visual Studio C++ build tools and a
Windows SDK. Install libclang for the default or MVCC build. For SQLite alone,
use `cargo test --locked --release --no-default-features --features bundled`.
Store data and backups in private local directories with appropriate ACLs.

### Direct SQLite access

For the recommended SQLite-only configuration, use this dependency.
`akidb_s::open` returns a `rusqlite::Connection` and enables WAL on the file.

```toml
[dependencies]
akidb-s = { path = "../akidb/products/akidb-s", default-features = false, features = ["bundled"] }
```

Run in a fresh directory. The example writes a row and reads it back
from a verified restore of a standalone backup.

```rust
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let db = akidb_s::open("notes.sqlite")?;
    db.execute("CREATE TABLE notes (body TEXT NOT NULL)", [])?;
    db.execute("INSERT INTO notes VALUES (?1)", ["hello"])?;
    akidb_s::backup(&db, "notes-backup.sqlite")?;

    akidb_s::restore("notes-backup.sqlite", "notes-restored.sqlite")?;
    let backup = akidb_s::open_existing("notes-restored.sqlite")?;
    let body: String = backup.query_row("SELECT body FROM notes", [], |row| row.get(0))?;
    assert_eq!(body, "hello");
    Ok(())
}
```

### Concurrent writes with Turso

For a workload that requires MVCC, explicitly enable the `bundled` and
`mvcc` features. The example uses `futures-executor` to drive the async API.
It transfers 15 between two accounts, takes a native backup, and reads the
exported balance with SQLite. For sustained writes, compare one reusable
managed session per worker with the automatic retry and admission behavior
of `write_batch` using the [application benchmark](QUALIFICATION.md#application-path-engine-comparison).

```toml
[dependencies]
akidb-s = { path = "../akidb/products/akidb-s", default-features = false, features = ["bundled", "mvcc"] }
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

### Build options

The existing 1.x default includes `bundled` and `mvcc` for compatibility.
Use `default-features = false` with `features = ["bundled"]` for SQLite-only
applications. Omit `bundled` to link the platform SQLite library. Add
`mvcc` when the application requires managed Turso. Applications that selected
`turso-preview` can keep using it as an alias for `mvcc`. On macOS, adding
`macos-fullfsync` requests `PRAGMA fullfsync=ON` on both backends. It can
substantially increase commit latency. The default keeps the engines'
normal `synchronous=FULL` behavior. All other platforms ignore this flag.

`mvcc` builds Turso from AkiDB's maintained fork,
[`defai-digital/turso`](https://github.com/defai-digital/turso), at the
commit pinned in `Cargo.toml`. The fork keeps the Turso 0.8.4 file format,
so existing MVCC databases open unchanged. The
[patch list](https://github.com/defai-digital/turso/blob/a1bb0ecbdd140488e40008cc5b84430ee407763a/FORK.md)
includes cleanup of expired database handles when an application opens
many distinct files. The [fork checks](https://github.com/defai-digital/akidb/actions/runs/50913190387)
verified this revision on Ubuntu 24.04, macOS 26 and Windows Server 2025,
including backup, restore and four crash recovery phases.
Cargo fetches the fork from GitHub to build the `mvcc` feature.

### Node.js binding (preview)

A preview N-API binding explicitly selects the managed MVCC `Database` API
for Node.js 22+ (including Electron) from CommonJS or ESM. It is outside
the qualified AkiDB-S 1.0 profile. `close()` closes sessions first, waits for admitted
native work and for a connection that is still opening, then releases the
handle. See [node/README.md](node/README.md) for build steps, the API, value
mapping and limits.

## Upgrading from 0.3.0

The pinned engines and file formats are unchanged. `akidb_s::Database`
and the `akidb_s::turso_preview` module still work. The new module name
is `akidb_s::mvcc`. The default features are `bundled` and `mvcc`.
The following changes matter when updating an application.

- Use `open` for provisioning. For routine startup, use `open_existing`
  or `Database::open_existing`. A missing or empty file is an error.
- Choose the [writer policy](#transactions-and-isolation) before sharing
  a handle. Plan a quiet period for DDL. A managed schema change can
  return `Busy` until other cursors and transactions finish.
- Call [verify_backup and restore](#migration-and-recovery) on an offline
  snapshot. Give each destination a fresh filename and keep the original.
- A transaction can reuse a successful foreign key check across unrelated
  writes. [Measure the cost](QUALIFICATION.md#managed-foreign-keys-in-040-dev1)
  for the planned batch size and child table sizes.

To rehearse an upgrade, extract a verified [0.3.0 source archive](#install-and-run)
beside the 1.2.1 package. In the 1.2.1 directory run the following with
Python 3.9 or later and the Rust build prerequisites.

```sh
python3 -B scripts/qualify-upgrade.py ../akidb-s-0.3.0 --output upgrade-results.json
```

The [runner](scripts/qualify-upgrade.py) builds the [same Rust application](examples/upgrade_fixture.rs)
against each package's lockfile. It uses disposable files and tests both
engines after clean shutdown and after the old application exits with a
delete pending. It checks committed rows, rejects an invalid child insert,
adds a new entry, reopens the databases and restores the new backups.
It verifies both generations of backups with the 1.0 restore APIs and
checks that a second restore preserves an occupied destination.
It restores the old backups separately and verifies that the old
application can still write and reopen them. Python's SQLite library checks
the WAL databases and SQLite exports independently. Use a new receipt
filename for each run.

For a real upgrade, stop writers and verify a backup with the old version
before changing binaries. Rehearse on copies first. To roll back, stop
the new version, preserve its files and restore the **pre-upgrade backup**
to a fresh path for the old version. Reconcile any writes made after the
backup separately. Opening upgraded live files with an older engine is
outside this test.

## Upgrading from 0.2.1

The following changes first appeared in **0.3.0**. The pinned engines and
database formats are unchanged. Back up the database before upgrading.

| 0.2.1 application code | 0.3.0 application code |
| --- | --- |
| `db.connect().await?` returns `turso::Connection` | It returns `akidb_s::Session`. Use one session per worker. |
| Helpers and transaction callbacks take `&turso::Connection` | Accept `&akidb_s::Session`. Return owned values from callbacks. |
| Raw `BEGIN`, `COMMIT` or `ROLLBACK` | Use a guard from `session.transaction().await?` or a database callback. |
| A statement can keep a driver connection alive after a guard is dropped | Managed statements and cursors borrow the session or guard. Drain or drop the cursor before the next operation. |
| A native backup can preserve broken references | Both backup APIs reject foreign key violations before publication. Check and repair the source separately. |

## Using managed sessions

Managed sessions accept single SELECT, INSERT, UPDATE and DELETE statements,
including supported CTEs. Create, alter or drop ordinary schema objects
outside transaction guards while traffic is paused. Use `execute_batch`
for parameter-free scripts. It checks the entire script before execution
and runs standalone writes in one transaction. A failure rolls back that
script. Inside a guard, a script joins the current transaction. Propagate
errors to the callback or roll back the guard to undo earlier statements.
Use `write_batch` for parameterized, retryable DML.

SELECT cursors stream rows and keep the session busy until drained or
dropped. Use `execute` for writes without result columns. Use `query`,
`query_row` on a prepared statement, or `write_batch` for `RETURNING`.
The managed API rejects top-level SELECT, read pragmas and `RETURNING`
in `execute` and `execute_batch` before running any SQL. It rejects DDL
and writes without `RETURNING` in `query` and `query_row`. A managed
`query` with `RETURNING` buffers its rows and completes the write before
returning the cursor. Limit the result size accordingly.

Standalone `RETURNING` writes reserve the writer with `BEGIN IMMEDIATE`.
If `query_row` gets no row, the operation returns `QueryReturnedNoRows`
and rolls back any trigger effects. Use `query` if zero rows should count
as success, for example with `ON CONFLICT DO NOTHING`. Inside a guard,
the enclosing transaction controls commit and rollback. Propagate errors
or roll back explicitly to undo trigger effects.

For repeated SQL, keep the managed statement returned by `prepare` or
`prepare_cached` to reuse its parameter layout. `prepare_cached` can also
reuse a compiled program. Each execution checks the supplied values and
gets a fresh driver statement so that a busy statement cannot hold open
a later write.

The managed API allows selected read-only pragmas such as
`PRAGMA foreign_keys` and `PRAGMA integrity_check`. It rejects transaction
control SQL, savepoints, pragma assignments and unsupported statement types,
including through prepared statements, queries and scripts. Use
`session.busy_timeout(duration)` to change the timeout.

For trusted engine tools on an automatic-policy handle, `db.connect_native().await?` exposes the raw
`turso::Connection`, including savepoints and checkpoint operations.
It selects the default transaction behavior at connection time. Reconnect
after schema changes. Native SQL and driver settings can bypass all managed
protections. **Never mix native writers with managed writers.** A native
concurrent insert can race a managed parent deletion and leave an orphan.
Turso 0.8.4 can also miss references on a serial parent deletion, for
example when the child key aliases its rowid. A native prepared statement
that returns a busy error can leave an implicit write open. Reset or drop
it before issuing more SQL on the connection. Use trusted SQL in both APIs.

## Transactions and isolation

Share a `Database` handle among workers and open a session per worker.
The default `WritePolicy::Automatic` chooses the write mode at each
transaction. For a cross-row rule such as keeping one worker on duty,
configure the shared handle before creating any sessions.

```rust
use akidb_s::{Database, WritePolicy};

async fn open_ledger() -> Result<Database, akidb_s::Error> {
    let db = Database::open_existing("ledger.db").await?;
    Ok(db.with_write_policy(WritePolicy::Immediate))
}
```

`Immediate` reserves the writer before the first read in a managed
transaction. It also applies to standalone writes, callbacks and batches.
It rejects explicit concurrent transactions and `connect_native`. All
participating writers must use this policy or an immediate transaction.
Make the decision and the change **inside the same transaction**.
Standalone reads still use separate snapshots. Independent opens and
clones or sessions created earlier retain their previous policy. The
choice is local to the configured handle and does not change the file.

Managed `write_batch` calls share a queue across handles to the same file
in this process. Each `Immediate` attempt waits up to five seconds for
its turn before opening a connection. A queue timeout returns a busy
error. The engine's busy timeout applies separately once connected.

Under `Automatic`, batches normally start concurrently. They can join the
queue when a recent schema check found foreign keys. A batch that hits
a write-write conflict queues its retries. When several such retries
overlap or one reaches its last attempt, new retry-enabled batches can
also queue until the conflicting calls finish. During mixed workloads,
a limited number of first attempts with at least three retries available
can proceed after a short wait. More conflicts or a final retry suspend
this option. Writes to unrelated rows can still wait. The queue guarantees
neither ordering nor success within the retry budget.

An automatic attempt that waits five seconds proceeds to the driver,
even on its last retry. It can still encounter a write conflict. While
waiting for its turn, a caller holds no connection or migration permit.
Every attempt checks the schema again before choosing its transaction
mode. See the [mixed-write measurements](QUALIFICATION.md#repeated-statements-and-mixed-writes)
for separate latency results on shared and unrelated rows.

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

- `session.transaction().await?` checks the current schema on every begin,
  including on connections opened before a migration. Use a mutable
  `Session` and finish the guard with `commit().await` or `rollback().await`.
  Dropping an unfinished guard or losing track of the transaction state
  discards the session. In 1.2.0, use `session.is_discarded()?` to determine
  whether to reconnect after finishing active operations.
  Prepare statements on the replacement session. After an ambiguous commit
  failure, verify the durable outcome before replaying the operation.
  If a statement aborts the transaction, the guard rejects further SQL.
- `write_batch(pairs, max_retries)` takes one INSERT, UPDATE or DELETE per
  `(sql, params)` pair. Use `()` for no parameters. Use
  `akidb_s::turso::IntoParams::into_params` for mixed parameter shapes.
  Supply every parameter. Positional lists extend through the largest
  slot number. Named lists bind each used slot once, with its prefix.
  If the only placeholder is `?3`, supply three positional values such
  as `[0, 0, 13]` or a single named binding `[("?3", 13)]`. Both bind
  the value 13 to slot 3. Repeated placeholders reuse a slot.
  Bind `Value::Null` explicitly for missing data. Batches and managed
  sessions reject missing or extra values, duplicate bindings and
  non-finite floats before execution. Adjacent statements with identical
  SQL share the initial parse and parameter layout. The last attempt can
  pass owned parameters to the driver without keeping another copy for
  replay. Raw connections retain their native binding semantics.
  A successful result contains one driver result per statement. With
  `RETURNING` inspect `rows()`, as the pinned driver can report zero
  `rows_affected()` when it returns rows. An UPDATE
  affecting zero rows still succeeds. Use `with_transaction` when the
  application needs to check preconditions before deciding to commit.
  On `BatchStatementFailed`, the zero-based index identifies the failure.
  Earlier entries in `results` describe completed statements even though
  their changes rolled back. Treat `BatchRollbackFailed` as an uncertain
  outcome and check the database before retrying.
- The batch retries recognized contention only after the previous transaction
  has ended. Each attempt gets a new connection and snapshot. Zero retries
  returns the first failure. The busy timeout applies inside an attempt
  and does not bound total request time. Keep retryable work free of
  external side effects. `is_contention` classifies the pinned driver's
  conflict errors. Under sustained contention on the same row, a batch can
  exhaust its retry limit. Consider `with_immediate_transaction` for
  those writers and measure latency with the expected load.
- `db.with_transaction(async |tx| { ... }).await` runs the callback once on
  a fresh session. Return `Ok(value)` to commit or a `turso::Error` to
  abort. The method explicitly finishes the transaction even if a deferred
  constraint fails at commit. Keep all statements, cursors and connection
  handles inside the callback. Do not issue transaction control SQL there.
  Use the supplied `tx` for every operation in the decision. A nested
  database callback or `write_batch` opens a separate connection and can
  wait on the outer transaction's writer lock.
  Cancellation during the callback discards its session. As with any
  interrupted commit, check durable state before retrying if cancellation
  overlaps the commit itself.
- Under `Automatic`, managed guards, `with_transaction` and `write_batch` use
  `BEGIN CONCURRENT` on schemas without foreign keys. Writers may commit
  changes to adjacent rows. Conflicts can also
  occur on index entries. Retry the entire decision on a fresh snapshot.
- Concurrent mode provides snapshot isolation. Two writers can read the
  same old values and commit changes to different rows, a form of write
  skew. For cross-row rules, use `db.with_immediate_transaction` or
  `session.transaction_with_behavior(TransactionBehavior::Immediate)`
  on **every participating writer**. Reserve the writer before reading.
  After contention, retry the entire decision, including the read. This
  pattern provides no general serializable isolation guarantee.
- When any table in `main` declares a foreign key, managed guards, batches
  and standalone writes use `BEGIN IMMEDIATE` for the entire database. An explicit
  `TransactionBehavior::Concurrent` request then fails. Finish all
  outstanding operations before changing the schema and resume traffic
  only after migrations finish. Managed DDL needs exclusive access to
  the file across handles in the process. Active transactions, streaming
  cursors and snapshot operations can block it. Conflicting operations
  return a busy error immediately. A prepared schema statement acquires
  exclusive access at execution. Drain cursors, finish transactions and
  retry the migration when the application is idle. This check does not
  cover native connections. Main-schema metadata is cached by
  `main.schema_version`. Schema scripts inspect their resulting schema
  before committing.

- Managed transactions validate every foreign key in `main`, including
  implicit and composite primary keys. A violation rolls back the transaction.
  The first write can scan child tables even for updates to unrelated data.
  Group related changes in one transaction and measure the cost with
  your own data. Prefer inserting parents first. Turso 0.8.4 can
  reject valid child-first writes with deferred keys and partial indexes.

### Parent key updates

Managed writes enforce ordinary immediate foreign keys before the next
statement, including trigger effects and implicit constraint `REPLACE`. A
failed reference check at this point aborts the transaction, so a later
statement cannot recreate a parent key to hide the violation. Ordinary
deferred references are checked at commit. Use `ON DELETE RESTRICT` when a
parent with children must not be replaced.

After the first successful immediate check in a transaction, subsequent
writes can reuse checks for other tables. With `NO ACTION` or `RESTRICT`
foreign keys and no main or temporary triggers, a write checks only the
references involving its target table. Related writes can require a full
check when a foreign key can modify its child or a trigger can modify
other tables. Deferred references are checked at commit. Results never
carry over to the next transaction.

Turso 0.8.4 can miss the transient deletion when a replacement recreates
the same key. The managed API therefore rejects explicit `REPLACE`,
`INSERT OR REPLACE` and `UPDATE OR REPLACE` on such parents, even if
the particular row has no children. Use a regular insert or an UPSERT to
update an existing parent in place. An outer replacement can also affect
an ordinary insert or update inside a trigger. Managed statements reject
that path when it can replace a restricted parent.

For an explicit parent key backed by a unique index, use the same
collation as each parent column declares. A different index collation
alone cannot qualify the parent key, even for byte-identical values.
Check existing definitions before migrating.

```sql
INSERT INTO parent(id, name) VALUES (?1, ?2)
ON CONFLICT(id) DO UPDATE SET name = excluded.name
```

On an `ON DELETE RESTRICT` parent, primary-key and unique constraints
with `ON CONFLICT REPLACE` are unsupported in managed transactions.
The same applies to triggers that explicitly delete or replace rows of
that parent, including temporary triggers. On a deferred `ON UPDATE RESTRICT`
parent, triggers that update the parent directly or through UPSERT `DO UPDATE`
are also unsupported. The check treats an unqualified target with that name as the
parent even when a temporary table shadows it.
Use distinct names or qualify direct writes to temporary tables with `temp.`.
Resolve these combinations before migrating.
Use the SQLite backend when an application depends
on exact SQLite statement and trigger behavior.

### Reserving a writer for a cross-row decision

For example, keep at least one worker on duty. All writers enforcing the
rule need to reserve the writer before counting workers. The callback
runs once and returns whether a row changed.

```rust
use akidb_s::{turso, Database};

async fn sign_off(db: &Database, id: i64) -> turso::Result<bool> {
    db.with_immediate_transaction(async |tx| {
        let row = tx.prepare("SELECT count(*) FROM duty WHERE active = 1")
            .await?.query_row(()).await?;
        if row.get::<i64>(0)? <= 1 {
            return Ok(false);
        }
        let changed = tx.execute(
            "UPDATE duty SET active = 0 WHERE id = ?1 AND active = 1", [id]
        ).await?;
        Ok(changed == 1)
    }).await
}
```

## Migration and recovery

| Operation | Result |
| --- | --- |
| `Database::import_sqlite(&source, "new.db").await?` | Imports a committed snapshot of a `rusqlite::Connection`, including committed WAL pages. Returns a new MVCC handle. |
| `db.backup("snapshot.db").await?` | Creates a standalone MVCC file. |
| `db.export_sqlite("exchange.sqlite").await?` | Creates a stock SQLite file. The live MVCC database keeps its format. |
| `akidb_s::backup(&source, "snapshot.sqlite")?` | Uses the SQLite online backup API. |
| `Database::verify_backup("snapshot.db").await?` | Validates a private copy of an offline MVCC backup. |
| `Database::restore("snapshot.db", "new.db").await?` | Validates the staged copy and publishes it. Open with `Database::open_existing`. |
| `akidb_s::verify_backup("snapshot.sqlite")?` | Checks SQLite structure and foreign keys on a private copy. |
| `akidb_s::restore("snapshot.sqlite", "new.sqlite")?` | Restores a standalone SQLite backup. Open with `akidb_s::open_existing`. |

Use a trusted, offline, single-file backup. A live database can depend
on journals. Make an online backup first. The restore APIs reject links
to the backup file, any adjacent journals, wrong formats and incomplete
pages. The page count in an MVCC backup must match its exact file size.
Use a UTF-8 `.db` name for native backups. The SQLite source must be in
rollback-journal format. Publication requires an unused destination that
has no existing journals and cannot serve as the journal of another
existing database.
Keep both directories private and stable throughout the operation.
Restore validates the staged file itself even after a separate verification.
A change to a stored value can leave the database structurally valid.
Keep a trusted checksum of the completed backup and compare it before
restoring. Check expected identities and balances after reopening.

The [offline tool](examples/restore.rs) verifies a backup with one path,
or restores it with two. Run only the commands for your engine.

```sh
cargo run --locked --release --example restore -- sqlite snapshot.sqlite
cargo run --locked --release --example restore -- sqlite snapshot.sqlite new.sqlite
cargo run --locked --release --example restore -- mvcc snapshot.db
cargo run --locked --release --example restore -- mvcc snapshot.db new.db
```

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

SQLite snapshots must pass both `integrity_check` and
`foreign_key_check`. Turso 0.8.4 does not implement the latter check.
For an MVCC backup with foreign keys, AkiDB-S converts a private copy of
the staged backup to SQLite for validation. Allow space for another full
copy and its journals. The published backup retains its MVCC format. A
failed reference check or conversion leaves the requested path unused.
No source rows are repaired. On Unix, exporting to a directory with a
non-UTF-8 name requires a UTF-8 temporary directory with room for the
converted file.

An abrupt process exit can leave Turso scratch files in the process
temporary directory. The qualification runner gives each crash child a
private temporary directory owned by the parent and checks cleanup on
exit. An application managing child processes can use the same pattern.
Keep scratch cleanup separate from the live database and its journals.

Backup, restore, import, export and first-time creation stage their output in
a hidden directory named `.akidb-s-staging-<random>` next to the destination.
AkiDB-S removes the directory on success and on error. An abrupt process exit
can leave it behind. A leftover directory is safe to delete once no AkiDB-S
process is writing to that location.

The tested interchange profile covers UTF-8 rowid tables, primary keys,
ordinary and unique indexes, INTEGER, REAL, TEXT, BLOB, NULL,
`application_id`, `user_version` and AUTOINCREMENT counters. Imports reject
non-UTF-8 encodings, virtual tables, generated columns, WITHOUT ROWID,
auto-vacuum, reserved `__turso_internal_` names, foreign-key violations
and malformed, orphaned or duplicate counters. In this MVCC version, use
table names without dots or embedded double quotes for `AUTOINCREMENT`.
On import the next id must exceed both the highest surviving key and
the SQLite counter. Implicit rowids can have gaps after a rollback and
can differ between engines.
Use an explicit key for application identity. Other dialect
features can fail conversion. Test application schemas, queries and migrations
before adoption. The Rust drivers expose distinct APIs. SQLite extensions,
C ABI compatibility and multiple application processes are outside this
profile.

### Interrupted checkpoints

If an application stops during a Turso checkpoint, keep the main file,
`-log` and `-wal` together. Do not delete a journal, even if it is empty.
With the application stopped, preserve a copy of the entire directory.
In 1.0, reopen the original path with `Database::open_existing`.

Turso 0.8.4 can report a missing logical log header if the process stops
after it empties the logical log but before it clears the WAL. For this
specific error, AkiDB-S checks that the logical log exists and is empty,
the WAL contains one complete checkpoint, and every page image already
matches the main file. Only then does Turso complete recovery. An absent
log, a torn header or a page mismatch cannot trigger this fallback. If
opening still fails, preserve the files and restore a verified backup to
a new path.

On Unix and Windows, native opens of the same file in this process
share a lock, including opens through path aliases. This isolates the
temporary recovery handle while allowing different files to open in
parallel. Other platforms use one process-wide lock. Connections and
transactions on an open database keep their normal concurrency.
The [macOS report](MACOS.md#interrupted-checkpoint-regression)
describes the original failure and the regression tests.

## Qualification

The [macOS](MACOS.md) and [Windows](WINDOWS.md) records cover SQL behavior,
transaction conflicts, backup races, migration, and recovery during commits
and checkpoints.
The [engine comparison](QUALIFICATION.md) explains the choice of
Turso MVCC and SQLite WAL. SQLite BEGIN CONCURRENT and HC-tree are
comparison builds only.

This package has its own Cargo workspace and lockfile. Start in
`products/akidb-s/` or the extracted source directory with
`sqlite3` on the search path. Each probe records the stock tool's
result in JSON. For Turso, the expected
`stock_sqlite_tool.status` is `failed` on a native file, and
`backup_restore.sqlite_export.status` must be `pass`. CI checks these
fields separately from the probe's exit status.

```sh
cargo test --locked
cargo test --locked --all-features
cargo test --locked --no-default-features --features bundled
cargo test --locked --no-default-features --features bundled,turso-preview --test managed
python3 -B -m unittest discover -s scripts
python3 -B scripts/qualify-soak.py --seconds 60 --output soak-results.json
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
