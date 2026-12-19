//! Task protocol preview (ADR-0001 SQLite WAL slice).
//!
//! **Preview:** this module is outside the 1.0 support contract until it is
//! qualified. Its API may change in 1.x minor releases.
//!
//! The module provides durable task claims with leased ownership, fenced
//! transitions, an append-only audit trail, operation deduplication and
//! pending delivery records on a SQLite WAL connection opened by
//! [`crate::open`] or [`crate::open_existing`].
//!
//! Scope: this module covers the SQLite WAL slice of ADR-0001, including a
//! local delivery dispatcher, a local recovery fence and an external recovery
//! control store. With the `mvcc` feature, [`mvcc`] provides the task
//! transitions and delivery records over managed Turso MVCC. The
//! cross-component SDK and coordinated recovery across components are not
//! included yet.
//!
//! The recovery generation lives in a separate SQLite file opened with
//! [`RecoveryControl::open`]. Keep that file outside any directory that is
//! backed up or restored with the task database, and never point it at the
//! task database itself. After restoring an older task database, dispatch
//! stays blocked until a new [`begin_recovery`] and matching
//! [`finish_recovery`] record the external generation in the restored
//! database.
//!
//! The task database also keeps a per-workspace write epoch, incremented on
//! every successful [`claim`] and committed [`transition`]. Before each send,
//! [`dispatch`] records the current database epoch in the control file as
//! `observed_epoch`. Dispatch, [`claim`], [`renew`] and [`transition`] treat
//! the task database as stale when the recovery generations differ or the
//! database epoch is below the control's `observed_epoch`. This detects a
//! restore that loses state a destination has already been sent. The check is
//! conservative: the recorded epoch covers every claim and transition
//! committed before the send, so a restore that loses a later unsent claim
//! also needs a recovery. A restore that loses only writes made after the last
//! send keeps its restored leases authoritative, as ADR-0001 allows.
//! [`begin_recovery`] raises the database epoch to at least
//! the observed epoch, clearing epoch staleness.
//!
//! [`claim`], [`renew`] and [`transition`] also consult `control` inside
//! their immediate transactions. When the task database generation differs
//! from the external generation, or the task database epoch is below the
//! control's observed epoch, as after restoring an older backup or while a
//! recovery has advanced `control` but not yet updated the task database,
//! they write nothing: `claim` and `renew` return `None`, and `transition`
//! returns [`TransitionOutcome::RecoveryPending`]. An operator pause or an
//! active recovery whose generations and epochs match does not block these
//! calls. This external generation fencing covers only the SQLite WAL API in
//! this module; the MVCC preview in [`mvcc`] keeps its recovery generation in
//! the database.
//!
//! Every write uses a `BEGIN IMMEDIATE` transaction and every statement is
//! scoped by `workspace_id`. Values are always bound parameters.
//!
//! # Errors
//!
//! Functions return [`rusqlite::Error`] (also exported as [`Error`]). Common
//! cases are:
//!
//! - `ConstraintViolation` when an insert violates a primary key, unique key
//!   or check constraint. A transition that fails this way is rolled back in
//!   full.
//! - `SqliteFailure` with `DatabaseBusy` when a writer cannot obtain the
//!   SQLite lock within the connection busy timeout.
//! - `QueryReturnedNoRows` for internal diagnostics when an expected row is
//!   missing; `claim`, `renew`, `lookup_operation` and delivery acknowledgements
//!   report absence through their return values instead.
//!
//! # Example
//!
//! ```no_run
//! use akidb_s::tasks::{self, Delivery, Transition};
//!
//! # fn demo() -> tasks::Result<()> {
//! let mut conn = akidb_s::open("tasks.db")?;
//! tasks::install(&conn)?;
//! let control = tasks::RecoveryControl::open("recovery-control.db")?;
//! tasks::create_task(&mut conn, "workspace-1", "task-1", "run-1", "queued")?;
//!
//! if let Some(lease) =
//!     tasks::claim(&mut conn, &control, "workspace-1", "task-1", "worker-1", 1_000, 30_000)?
//! {
//!     tasks::transition(
//!         &mut conn,
//!         &control,
//!         &lease,
//!         &Transition {
//!             attempt_id: "attempt-1".into(),
//!             operation_id: "op-1".into(),
//!             expected_revision: lease.revision,
//!             new_state: "running".into(),
//!             checkpoint: Some("step-1".into()),
//!             event_id: "evt-1".into(),
//!             sequence: 1,
//!             kind: "started".into(),
//!             payload: "{}".into(),
//!             deliveries: vec![Delivery {
//!                 destination: "retrieval".into(),
//!                 payload: "{}".into(),
//!             }],
//!         },
//!         1_001,
//!     )?;
//! }
//! # Ok(())
//! # }
//! ```

use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use std::{path::Path, time::Duration};

/// SQLite error type returned by this module.
pub use rusqlite::Error;

/// Result alias for task protocol operations.
pub type Result<T> = rusqlite::Result<T>;

// Report a caller error through the rusqlite error type this module returns.
fn invalid_input(message: &'static str) -> Error {
    Error::ToSqlConversionFailure(Box::new(std::io::Error::new(
        std::io::ErrorKind::InvalidInput,
        message,
    )))
}

pub(crate) const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS akidb_tasks (
    workspace_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    state TEXT NOT NULL,
    revision INTEGER NOT NULL,
    lease_owner TEXT,
    lease_version INTEGER NOT NULL DEFAULT 0,
    lease_expires_ms INTEGER,
    checkpoint TEXT,
    checkpoint_version INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(workspace_id, task_id)
);

CREATE TABLE IF NOT EXISTS akidb_task_events (
    workspace_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    operation_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    recorded_ms INTEGER NOT NULL,
    PRIMARY KEY(workspace_id, event_id),
    UNIQUE(workspace_id, task_id, run_id, sequence)
);

CREATE TRIGGER IF NOT EXISTS akidb_task_events_no_update
BEFORE UPDATE ON akidb_task_events
BEGIN
    SELECT RAISE(ABORT, 'akidb_task_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS akidb_task_events_no_delete
BEFORE DELETE ON akidb_task_events
BEGIN
    SELECT RAISE(ABORT, 'akidb_task_events is append-only');
END;

CREATE TABLE IF NOT EXISTS akidb_task_operations (
    workspace_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    event_id TEXT NOT NULL,
    PRIMARY KEY(workspace_id, operation_id)
);

CREATE TABLE IF NOT EXISTS akidb_task_deliveries (
    workspace_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    destination TEXT NOT NULL,
    task_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending', 'delivered', 'blocked')),
    attempts INTEGER NOT NULL DEFAULT 0,
    updated_ms INTEGER NOT NULL,
    PRIMARY KEY(workspace_id, operation_id, destination)
);

CREATE TABLE IF NOT EXISTS akidb_task_epoch (
    workspace_id TEXT PRIMARY KEY,
    epoch INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS akidb_task_control (
    workspace_id TEXT NOT NULL PRIMARY KEY,
    delivery_paused INTEGER NOT NULL DEFAULT 0 CHECK(delivery_paused IN (0,1)),
    recovery_active INTEGER NOT NULL DEFAULT 0 CHECK(recovery_active IN (0,1)),
    recovery_generation INTEGER NOT NULL DEFAULT 0,
    updated_ms INTEGER NOT NULL
);
"#;

const RECOVERY_CONTROL_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS akidb_recovery_control (
    workspace_id TEXT NOT NULL PRIMARY KEY,
    generation INTEGER NOT NULL,
    active INTEGER NOT NULL CHECK(active IN (0,1)),
    observed_epoch INTEGER NOT NULL DEFAULT 0,
    updated_ms INTEGER NOT NULL
);
"#;

/// A held task lease.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Lease {
    pub workspace_id: String,
    pub task_id: String,
    pub run_id: String,
    pub owner: String,
    pub lease_version: i64,
    pub expires_ms: i64,
    pub revision: i64,
}

/// One intended external delivery attached to a transition.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Delivery {
    pub destination: String,
    pub payload: String,
}

/// A task state transition committed with its audit event and deliveries.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Transition {
    pub attempt_id: String,
    pub operation_id: String,
    pub expected_revision: i64,
    pub new_state: String,
    pub checkpoint: Option<String>,
    pub event_id: String,
    pub sequence: i64,
    pub kind: String,
    pub payload: String,
    pub deliveries: Vec<Delivery>,
}

/// Result of attempting a transition.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransitionOutcome {
    /// The transaction committed at this new task revision.
    Committed { revision: i64 },
    /// The operation was already committed for this task at this revision.
    AlreadyCommitted { revision: i64 },
    /// The operation ID is already recorded for a different task in this
    /// workspace. Nothing was written; reconcile with the owner.
    ConflictingOperation { task_id: String },
    /// The conditional update matched no row.
    Stale {
        current_revision: i64,
        current_lease_version: i64,
    },
    /// The task database and external [`RecoveryControl`] record different
    /// recovery generations, or the task database write epoch is below the
    /// control's observed epoch, as after restoring an older backup or while
    /// a recovery has advanced the control but not yet the task database.
    /// Nothing was written; begin and finish a new recovery before retrying.
    RecoveryPending,
}

/// A durable operation record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommittedOperation {
    pub workspace_id: String,
    pub operation_id: String,
    pub task_id: String,
    pub revision: i64,
    pub event_id: String,
}

/// A delivery awaiting dispatch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingDelivery {
    pub workspace_id: String,
    pub operation_id: String,
    pub destination: String,
    pub task_id: String,
    pub payload: String,
    pub status: String,
    pub attempts: i64,
    pub updated_ms: i64,
}

/// Result of acknowledging a delivery.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeliveryAck {
    /// This call moved a pending delivery to delivered.
    Delivered,
    /// The delivery was already delivered; nothing changed.
    AlreadyDelivered,
    /// The delivery is blocked for review; nothing changed.
    Blocked,
    /// No matching delivery exists in this workspace.
    Unknown,
}

/// Outcome reported by the sender callback for one pending delivery.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendOutcome {
    /// The destination accepted the delivery; the record is marked delivered.
    Delivered,
    /// The send failed or was not attempted; the record stays pending.
    Retry,
    /// The destination outcome is unknown; the record is blocked for review.
    Uncertain,
}

/// Result of one dispatch pass over pending deliveries.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DispatchReport {
    pub delivered: u64,
    pub retried: u64,
    pub blocked: u64,
    pub paused: bool,
    /// True when dispatch stopped because the task database is older than the
    /// external recovery control (restored): the recovery generations differ
    /// or the database write epoch is below the control's observed epoch.
    pub stale_generation: bool,
}

/// Result of beginning recovery for one workspace.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecoveryFence {
    pub workspace_id: String,
    pub generation: i64,
    pub fenced_tasks: u64,
}

/// Delivery counts for one destination in a workspace.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DestinationCounts {
    pub destination: String,
    pub pending: i64,
    pub blocked: i64,
    pub delivered: i64,
}

/// Consistent summary of task protocol state for one workspace.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecoveryManifest {
    pub workspace_id: String,
    pub schema_version: i64,
    /// Generation recorded in the workspace's task database control row.
    pub recovery_generation: i64,
    /// Generation recorded in the external [`RecoveryControl`] file.
    pub external_generation: i64,
    /// Highest task-database write epoch recorded in the external
    /// [`RecoveryControl`] file before a send.
    pub observed_epoch: i64,
    /// Current write epoch stored in the workspace's task database.
    pub database_epoch: i64,
    /// True while the external control file marks recovery active.
    pub external_active: bool,
    /// True when deliveries are paused for any reason.
    pub delivery_paused: bool,
    /// True when an operator paused deliveries with [`pause_deliveries`].
    pub operator_paused: bool,
    /// True between [`begin_recovery`] and a matching [`finish_recovery`].
    pub recovery_active: bool,
    pub tasks: i64,
    pub max_revision: i64,
    pub events: i64,
    pub operations: i64,
    pub pending_deliveries: i64,
    pub blocked_deliveries: i64,
    pub delivered_deliveries: i64,
    /// Delivery counts per destination, sorted by destination, with one entry
    /// for each destination that has any delivery row in the workspace.
    pub destinations: Vec<DestinationCounts>,
}

/// External recovery control store kept outside task database backups.
///
/// The file records, for each workspace, the latest recovery generation,
/// whether recovery is active and the highest task-database write epoch
/// observed before a delivery send. Keep it outside any directory that is backed up
/// or restored together with the task database, and never point it at the task
/// database file itself.
///
/// The store uses SQLite WAL with `PRAGMA synchronous=FULL`. Every write runs
/// in a `BEGIN IMMEDIATE` transaction.
pub struct RecoveryControl {
    conn: Connection,
}

impl RecoveryControl {
    /// Open or create the external recovery control file.
    ///
    /// The file must not sit inside a directory that is backed up or restored
    /// with the task database, and must not be the task database itself. A
    /// file that already contains the `akidb_tasks` table is refused, and
    /// [`install`] refuses a task database that already contains
    /// `akidb_recovery_control`.
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let mut conn = Connection::open(path)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        let has_tasks: i64 = conn.query_row(
            "SELECT EXISTS(
                 SELECT 1 FROM sqlite_master
                  WHERE type = 'table' AND name = 'akidb_tasks'
             )",
            [],
            |row| row.get(0),
        )?;
        if has_tasks != 0 {
            return Err(invalid_input(
                "recovery control file must not be the task database",
            ));
        }
        conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;")?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch(RECOVERY_CONTROL_SCHEMA)?;
        tx.commit()?;
        Ok(Self { conn })
    }

    fn state(&self, workspace_id: &str) -> Result<(i64, bool, i64)> {
        let row: Option<(i64, i64, i64)> = self
            .conn
            .query_row(
                "SELECT generation, active, observed_epoch
                   FROM akidb_recovery_control
                  WHERE workspace_id = ?1",
                params![workspace_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        Ok(match row {
            Some((generation, active, observed_epoch)) => (generation, active != 0, observed_epoch),
            None => (0, false, 0),
        })
    }

    // Record the database write epoch before a delivery send. The update only
    // applies when the value increases; a missing row starts from epoch 0.
    fn observe_epoch(&self, workspace_id: &str, epoch: i64, now_ms: i64) -> Result<bool> {
        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "INSERT INTO akidb_recovery_control
                (workspace_id, generation, active, observed_epoch, updated_ms)
             VALUES (?1, 0, 0, ?2, ?3)
             ON CONFLICT(workspace_id) DO UPDATE
                 SET observed_epoch = excluded.observed_epoch,
                     updated_ms = excluded.updated_ms
               WHERE excluded.observed_epoch
                     > akidb_recovery_control.observed_epoch",
            params![workspace_id, epoch, now_ms],
        )?;
        tx.commit()?;
        Ok(changed == 1)
    }

    fn advance(&mut self, workspace_id: &str, now_ms: i64) -> Result<i64> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO akidb_recovery_control
                (workspace_id, generation, active, updated_ms)
             VALUES (?1, 1, 1, ?2)
             ON CONFLICT(workspace_id) DO UPDATE
                 SET generation = generation + 1,
                     active = 1,
                     updated_ms = excluded.updated_ms",
            params![workspace_id, now_ms],
        )?;
        let generation: i64 = tx.query_row(
            "SELECT generation
               FROM akidb_recovery_control
              WHERE workspace_id = ?1",
            params![workspace_id],
            |row| row.get(0),
        )?;
        tx.commit()?;
        Ok(generation)
    }
}

/// Install the task protocol tables and triggers. Safe to call repeatedly.
///
/// A database that already contains `akidb_recovery_control` is refused, so
/// the task database and the external recovery control file cannot be the
/// same file in either creation order.
pub fn install(conn: &Connection) -> Result<()> {
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    let has_control: i64 = tx.query_row(
        "SELECT EXISTS(
             SELECT 1 FROM sqlite_master
              WHERE type = 'table' AND name = 'akidb_recovery_control'
         )",
        [],
        |row| row.get(0),
    )?;
    if has_control != 0 {
        tx.rollback()?;
        return Err(invalid_input(
            "task database must not be the recovery control file",
        ));
    }
    tx.execute_batch(SCHEMA)?;
    tx.commit()
}

// Read the workspace's current task-database write epoch; an absent row means
// zero writes.
fn read_database_epoch(conn: &Connection, workspace_id: &str) -> Result<i64> {
    let epoch: Option<i64> = conn
        .query_row(
            "SELECT epoch
               FROM akidb_task_epoch
              WHERE workspace_id = ?1",
            params![workspace_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(epoch.unwrap_or(0))
}

// Advance the workspace write epoch in the same transaction as the claim or
// committed transition that changed task state.
fn increment_database_epoch(conn: &Connection, workspace_id: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO akidb_task_epoch (workspace_id, epoch)
         VALUES (?1, 1)
         ON CONFLICT(workspace_id) DO UPDATE
             SET epoch = epoch + 1",
        params![workspace_id],
    )?;
    Ok(())
}

/// Create a task at revision 1. Returns `false` if it already exists.
pub fn create_task(
    conn: &mut Connection,
    workspace_id: &str,
    task_id: &str,
    run_id: &str,
    initial_state: &str,
) -> Result<bool> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let changed = tx.execute(
        "INSERT OR IGNORE INTO akidb_tasks
            (workspace_id, task_id, run_id, state, revision)
         VALUES (?1, ?2, ?3, ?4, 1)",
        params![workspace_id, task_id, run_id, initial_state],
    )?;
    tx.commit()?;
    Ok(changed == 1)
}

/// Claim a task when it has no owner or its lease has expired.
///
/// Returns `None` when another live lease holds the task, or when the task
/// database is stale against `control`: its recovery generation differs or
/// its write epoch is below the control's observed epoch. In the latter cases
/// nothing is written. An operator pause or an active recovery whose
/// generations and epochs match does not prevent a claim.
pub fn claim(
    conn: &mut Connection,
    control: &RecoveryControl,
    workspace_id: &str,
    task_id: &str,
    worker: &str,
    now_ms: i64,
    lease_ms: i64,
) -> Result<Option<Lease>> {
    if lease_ms <= 0 {
        return Err(invalid_input("lease_ms must be positive"));
    }
    let expires_ms = now_ms.saturating_add(lease_ms);
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if delivery_gate(&tx, control, workspace_id)?.stale_generation {
        tx.rollback()?;
        return Ok(None);
    }
    let changed = tx.execute(
        "UPDATE akidb_tasks
            SET lease_owner = ?3,
                lease_version = lease_version + 1,
                lease_expires_ms = ?4
          WHERE workspace_id = ?1
            AND task_id = ?2
            AND (lease_owner IS NULL OR lease_expires_ms <= ?5)",
        params![workspace_id, task_id, worker, expires_ms, now_ms],
    )?;
    if changed == 0 {
        tx.rollback()?;
        return Ok(None);
    }
    let lease = tx.query_row(
        "SELECT run_id, lease_version, lease_expires_ms, revision
           FROM akidb_tasks
          WHERE workspace_id = ?1 AND task_id = ?2",
        params![workspace_id, task_id],
        |row| {
            Ok(Lease {
                workspace_id: workspace_id.to_owned(),
                task_id: task_id.to_owned(),
                run_id: row.get(0)?,
                owner: worker.to_owned(),
                lease_version: row.get(1)?,
                expires_ms: row.get(2)?,
                revision: row.get(3)?,
            })
        },
    )?;
    increment_database_epoch(&tx, workspace_id)?;
    tx.commit()?;
    Ok(Some(lease))
}

/// Renew a lease. Only the current owner with the same lease version and an
/// unexpired lease can renew; otherwise returns `None`.
///
/// Returns `None` without writing when the task database is stale against
/// `control`: its recovery generation differs or its write epoch is below the
/// control's observed epoch. An operator pause or an active recovery whose
/// generations and epochs match does not prevent renewal.
pub fn renew(
    conn: &mut Connection,
    control: &RecoveryControl,
    lease: &Lease,
    now_ms: i64,
    lease_ms: i64,
) -> Result<Option<Lease>> {
    if lease_ms <= 0 {
        return Err(invalid_input("lease_ms must be positive"));
    }
    let expires_ms = now_ms.saturating_add(lease_ms);
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if delivery_gate(&tx, control, &lease.workspace_id)?.stale_generation {
        tx.rollback()?;
        return Ok(None);
    }
    let changed = tx.execute(
        "UPDATE akidb_tasks
            SET lease_expires_ms = ?5
          WHERE workspace_id = ?1
            AND task_id = ?2
            AND lease_owner = ?3
            AND lease_version = ?4
            AND lease_expires_ms > ?6
            AND run_id = ?7",
        params![
            lease.workspace_id,
            lease.task_id,
            lease.owner,
            lease.lease_version,
            expires_ms,
            now_ms,
            lease.run_id,
        ],
    )?;
    if changed == 0 {
        tx.rollback()?;
        return Ok(None);
    }
    let revision: i64 = tx.query_row(
        "SELECT revision FROM akidb_tasks WHERE workspace_id = ?1 AND task_id = ?2",
        params![lease.workspace_id, lease.task_id],
        |row| row.get(0),
    )?;
    tx.commit()?;
    let mut renewed = lease.clone();
    renewed.expires_ms = expires_ms;
    renewed.revision = revision;
    Ok(Some(renewed))
}

/// Commit a fenced task transition in one immediate transaction.
///
/// If the task database is stale against `control` because recovery
/// generations differ or the database write epoch is below the control's
/// observed epoch, writes nothing and returns
/// [`TransitionOutcome::RecoveryPending`]. An operator pause or an active
/// recovery whose generations and epochs match does not prevent a transition.
///
/// If the operation is already recorded for this task, returns
/// [`TransitionOutcome::AlreadyCommitted`] without writing anything. If it is
/// recorded for another task in the workspace, returns
/// [`TransitionOutcome::ConflictingOperation`], also without writing.
/// Otherwise the task update, audit event, operation record and pending
/// deliveries commit together or not at all.
pub fn transition(
    conn: &mut Connection,
    control: &RecoveryControl,
    lease: &Lease,
    transition: &Transition,
    now_ms: i64,
) -> Result<TransitionOutcome> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if delivery_gate(&tx, control, &lease.workspace_id)?.stale_generation {
        tx.rollback()?;
        return Ok(TransitionOutcome::RecoveryPending);
    }
    let existing: Option<(i64, String)> = tx
        .query_row(
            "SELECT revision, task_id
               FROM akidb_task_operations
              WHERE workspace_id = ?1 AND operation_id = ?2",
            params![lease.workspace_id, transition.operation_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    if let Some((revision, task_id)) = existing {
        // A lost acknowledgement retries the same transition. A key reused
        // for another task, or with a different event or deliveries, is a
        // conflicting duplicate, not a retry.
        let same = task_id == lease.task_id && same_effect(&tx, lease, transition)?;
        tx.rollback()?;
        return Ok(if same {
            TransitionOutcome::AlreadyCommitted { revision }
        } else {
            TransitionOutcome::ConflictingOperation { task_id }
        });
    }

    let changed = tx.execute(
        "UPDATE akidb_tasks
            SET state = ?1,
                revision = revision + 1,
                checkpoint = CASE WHEN ?2 IS NOT NULL THEN ?2 ELSE checkpoint END,
                checkpoint_version = CASE
                    WHEN ?2 IS NOT NULL THEN checkpoint_version + 1
                    ELSE checkpoint_version
                END
          WHERE workspace_id = ?3
            AND task_id = ?4
            AND revision = ?5
            AND lease_owner = ?6
            AND lease_version = ?7
            AND lease_expires_ms > ?8
            AND run_id = ?9",
        params![
            transition.new_state,
            transition.checkpoint,
            lease.workspace_id,
            lease.task_id,
            transition.expected_revision,
            lease.owner,
            lease.lease_version,
            now_ms,
            lease.run_id,
        ],
    )?;
    if changed == 0 {
        let current = tx
            .query_row(
                "SELECT revision, lease_version
                   FROM akidb_tasks
                  WHERE workspace_id = ?1 AND task_id = ?2",
                params![lease.workspace_id, lease.task_id],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
            )
            .optional()?;
        tx.rollback()?;
        let (current_revision, current_lease_version) = current.unwrap_or((0, 0));
        return Ok(TransitionOutcome::Stale {
            current_revision,
            current_lease_version,
        });
    }

    let new_revision = transition.expected_revision + 1;
    tx.execute(
        "INSERT INTO akidb_task_events
            (workspace_id, event_id, task_id, run_id, attempt_id, sequence,
             operation_id, kind, payload, recorded_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            lease.workspace_id,
            transition.event_id,
            lease.task_id,
            lease.run_id,
            transition.attempt_id,
            transition.sequence,
            transition.operation_id,
            transition.kind,
            transition.payload,
            now_ms,
        ],
    )?;
    tx.execute(
        "INSERT INTO akidb_task_operations
            (workspace_id, operation_id, task_id, revision, event_id)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            lease.workspace_id,
            transition.operation_id,
            lease.task_id,
            new_revision,
            transition.event_id,
        ],
    )?;
    for delivery in &transition.deliveries {
        tx.execute(
            "INSERT INTO akidb_task_deliveries
                (workspace_id, operation_id, destination, task_id, payload,
                 status, attempts, updated_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, 'pending', 0, ?6)",
            params![
                lease.workspace_id,
                transition.operation_id,
                delivery.destination,
                lease.task_id,
                delivery.payload,
                now_ms,
            ],
        )?;
    }
    increment_database_epoch(&tx, &lease.workspace_id)?;
    tx.commit()?;
    Ok(TransitionOutcome::Committed {
        revision: new_revision,
    })
}

// Compare a retried transition with the event and deliveries recorded under
// its operation ID. State and checkpoint can change after the commit, so the
// recorded event and deliveries identify the original effect.
fn same_effect(tx: &Transaction<'_>, lease: &Lease, transition: &Transition) -> Result<bool> {
    let event: Option<(String, i64, String, String)> = tx
        .query_row(
            "SELECT e.event_id, e.sequence, e.kind, e.payload
               FROM akidb_task_operations o
               JOIN akidb_task_events e
                 ON e.workspace_id = o.workspace_id AND e.event_id = o.event_id
              WHERE o.workspace_id = ?1 AND o.operation_id = ?2",
            params![lease.workspace_id, transition.operation_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    let expected = (
        transition.event_id.clone(),
        transition.sequence,
        transition.kind.clone(),
        transition.payload.clone(),
    );
    if event.as_ref() != Some(&expected) {
        return Ok(false);
    }
    let mut stmt = tx.prepare(
        "SELECT destination, payload
           FROM akidb_task_deliveries
          WHERE workspace_id = ?1 AND operation_id = ?2
          ORDER BY destination",
    )?;
    let stored = stmt
        .query_map(
            params![lease.workspace_id, transition.operation_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )?
        .collect::<Result<Vec<_>>>()?;
    let mut requested: Vec<(String, String)> = transition
        .deliveries
        .iter()
        .map(|d| (d.destination.clone(), d.payload.clone()))
        .collect();
    requested.sort();
    Ok(stored == requested)
}

/// Look up a committed operation in one workspace.
pub fn lookup_operation(
    conn: &Connection,
    workspace_id: &str,
    operation_id: &str,
) -> Result<Option<CommittedOperation>> {
    conn.query_row(
        "SELECT workspace_id, operation_id, task_id, revision, event_id
           FROM akidb_task_operations
          WHERE workspace_id = ?1 AND operation_id = ?2",
        params![workspace_id, operation_id],
        |row| {
            Ok(CommittedOperation {
                workspace_id: row.get(0)?,
                operation_id: row.get(1)?,
                task_id: row.get(2)?,
                revision: row.get(3)?,
                event_id: row.get(4)?,
            })
        },
    )
    .optional()
}

/// Read pending deliveries ordered by `(updated_ms, operation_id, destination)`.
pub fn pending_deliveries(
    conn: &Connection,
    workspace_id: &str,
    limit: i64,
) -> Result<Vec<PendingDelivery>> {
    // SQLite treats a negative LIMIT as unbounded.
    if limit <= 0 {
        return Ok(Vec::new());
    }
    let mut stmt = conn.prepare(
        "SELECT workspace_id, operation_id, destination, task_id, payload,
                status, attempts, updated_ms
           FROM akidb_task_deliveries
          WHERE workspace_id = ?1 AND status = 'pending'
          ORDER BY updated_ms ASC, operation_id ASC, destination ASC
          LIMIT ?2",
    )?;
    let rows = stmt.query_map(params![workspace_id, limit], |row| {
        Ok(PendingDelivery {
            workspace_id: row.get(0)?,
            operation_id: row.get(1)?,
            destination: row.get(2)?,
            task_id: row.get(3)?,
            payload: row.get(4)?,
            status: row.get(5)?,
            attempts: row.get(6)?,
            updated_ms: row.get(7)?,
        })
    })?;
    rows.collect()
}

/// Increment the attempt count of a pending delivery and record the attempt
/// time. Returns `false`, changing nothing, when the delivery is unknown,
/// delivered or blocked.
pub fn record_attempt(
    conn: &mut Connection,
    workspace_id: &str,
    operation_id: &str,
    destination: &str,
    now_ms: i64,
) -> Result<bool> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let changed = tx.execute(
        "UPDATE akidb_task_deliveries
            SET attempts = attempts + 1,
                updated_ms = ?4
          WHERE workspace_id = ?1
            AND operation_id = ?2
            AND destination = ?3
            AND status = 'pending'",
        params![workspace_id, operation_id, destination, now_ms],
    )?;
    tx.commit()?;
    Ok(changed == 1)
}

/// Acknowledge a delivery idempotently.
///
/// Returns [`DeliveryAck::Delivered`] the first time and
/// [`DeliveryAck::AlreadyDelivered`] on repeats. Blocked deliveries return
/// [`DeliveryAck::Blocked`] and unknown deliveries return
/// [`DeliveryAck::Unknown`]; neither changes any row.
pub fn mark_delivered(
    conn: &mut Connection,
    workspace_id: &str,
    operation_id: &str,
    destination: &str,
    now_ms: i64,
) -> Result<DeliveryAck> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let status: Option<String> = tx
        .query_row(
            "SELECT status
               FROM akidb_task_deliveries
              WHERE workspace_id = ?1
                AND operation_id = ?2
                AND destination = ?3",
            params![workspace_id, operation_id, destination],
            |row| row.get(0),
        )
        .optional()?;
    let ack = match status.as_deref() {
        None => DeliveryAck::Unknown,
        Some("pending") => {
            tx.execute(
                "UPDATE akidb_task_deliveries
                    SET status = 'delivered',
                        updated_ms = ?4
                  WHERE workspace_id = ?1
                    AND operation_id = ?2
                    AND destination = ?3
                    AND status = 'pending'",
                params![workspace_id, operation_id, destination, now_ms],
            )?;
            DeliveryAck::Delivered
        }
        Some("delivered") => DeliveryAck::AlreadyDelivered,
        Some("blocked") => DeliveryAck::Blocked,
        Some(_) => DeliveryAck::Unknown,
    };
    tx.commit()?;
    Ok(ack)
}

/// Move a pending delivery to blocked for review.
///
/// Returns `true` when a pending row changed to blocked and `false`
/// otherwise.
pub fn block_delivery(
    conn: &mut Connection,
    workspace_id: &str,
    operation_id: &str,
    destination: &str,
    now_ms: i64,
) -> Result<bool> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let changed = tx.execute(
        "UPDATE akidb_task_deliveries
            SET status = 'blocked',
                updated_ms = ?4
          WHERE workspace_id = ?1
            AND operation_id = ?2
            AND destination = ?3
            AND status = 'pending'",
        params![workspace_id, operation_id, destination, now_ms],
    )?;
    tx.commit()?;
    Ok(changed == 1)
}

/// How an operator resolves a blocked delivery after checking the
/// destination with its `lookup`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlockedResolution {
    /// The destination holds this exact effect; mark the delivery delivered.
    Delivered,
    /// The destination does not hold it; return the delivery to pending so
    /// dispatch sends it again.
    Retry,
}

/// Resolve a blocked delivery, as recovery step 2 in ADR-0006 requires.
///
/// Call it only after the destination's `lookup` has answered: `Delivered`
/// when it holds this exact effect, `Retry` when it holds nothing for the
/// operation. A conflict stays blocked. Returns `true` when a blocked row
/// changed and `false` otherwise, so a repeat is harmless.
pub fn resolve_blocked_delivery(
    conn: &mut Connection,
    workspace_id: &str,
    operation_id: &str,
    destination: &str,
    resolution: BlockedResolution,
    now_ms: i64,
) -> Result<bool> {
    let status = match resolution {
        BlockedResolution::Delivered => "delivered",
        BlockedResolution::Retry => "pending",
    };
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let changed = tx.execute(
        "UPDATE akidb_task_deliveries
            SET status = ?4,
                updated_ms = ?5
          WHERE workspace_id = ?1
            AND operation_id = ?2
            AND destination = ?3
            AND status = 'blocked'",
        params![workspace_id, operation_id, destination, status, now_ms],
    )?;
    tx.commit()?;
    Ok(changed == 1)
}

#[derive(Clone, Copy)]
struct DeliveryGate {
    paused: bool,
    stale_generation: bool,
}

// Deliveries stop while an operator pause, a database recovery pause, an
// active external recovery, a generation mismatch or a database write epoch
// below the control's observed epoch is in effect.
fn delivery_gate(
    conn: &Connection,
    control: &RecoveryControl,
    workspace_id: &str,
) -> Result<DeliveryGate> {
    let database_row: Option<(i64, i64, i64)> = conn
        .query_row(
            "SELECT delivery_paused, recovery_active, recovery_generation
               FROM akidb_task_control
              WHERE workspace_id = ?1",
            params![workspace_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let (operator_paused, recovery_active, database_generation) = database_row.unwrap_or((0, 0, 0));
    let (external_generation, external_active, observed_epoch) = control.state(workspace_id)?;
    let database_epoch = read_database_epoch(conn, workspace_id)?;
    let stale_generation =
        database_generation != external_generation || database_epoch < observed_epoch;
    let paused =
        operator_paused != 0 || recovery_active != 0 || external_active || stale_generation;
    Ok(DeliveryGate {
        paused,
        stale_generation,
    })
}

enum Attempt {
    Recorded,
    NotPending,
    Blocked { stale_generation: bool },
}

// Check the pause flags and count the attempt in one write transaction, so
// a pause committed before the attempt always stops the send.
fn start_attempt(
    conn: &mut Connection,
    control: &RecoveryControl,
    workspace_id: &str,
    operation_id: &str,
    destination: &str,
    now_ms: i64,
) -> Result<Attempt> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let gate = delivery_gate(&tx, control, workspace_id)?;
    if gate.paused {
        tx.commit()?;
        return Ok(Attempt::Blocked {
            stale_generation: gate.stale_generation,
        });
    }
    let changed = tx.execute(
        "UPDATE akidb_task_deliveries
            SET attempts = attempts + 1,
                updated_ms = ?4
          WHERE workspace_id = ?1
            AND operation_id = ?2
            AND destination = ?3
            AND status = 'pending'",
        params![workspace_id, operation_id, destination, now_ms],
    )?;
    if changed != 1 {
        tx.commit()?;
        return Ok(Attempt::NotPending);
    }
    // The attempt is counted in this transaction, so read the database epoch
    // it will leave behind. Record a higher epoch in the external control and
    // commit that first, before this attempt commits and permits the send. A
    // crash before the control commit rolls back the attempt and sends
    // nothing; a crash after it leaves a counted but unsent attempt, which is
    // conservative. The reverse order could send with the control still
    // behind the task database epoch.
    let database_epoch = read_database_epoch(&tx, workspace_id)?;
    let (_, _, observed_epoch) = control.state(workspace_id)?;
    if database_epoch > observed_epoch {
        control.observe_epoch(workspace_id, database_epoch, now_ms)?;
    }
    tx.commit()?;
    Ok(Attempt::Recorded)
}

fn set_delivery_paused(
    conn: &mut Connection,
    workspace_id: &str,
    paused: bool,
    now_ms: i64,
) -> Result<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute(
        "INSERT INTO akidb_task_control
            (workspace_id, delivery_paused, recovery_generation, updated_ms)
         VALUES (?1, ?2, 0, ?3)
         ON CONFLICT(workspace_id) DO UPDATE
             SET delivery_paused = excluded.delivery_paused,
                 updated_ms = excluded.updated_ms",
        params![workspace_id, if paused { 1 } else { 0 }, now_ms],
    )?;
    tx.commit()?;
    Ok(())
}

/// Stop dispatching deliveries for one workspace.
///
/// This sets the operator pause. It is separate from the recovery pause, so
/// [`finish_recovery`] leaves it in place. The control row is created if
/// needed. Other workspaces are unaffected.
pub fn pause_deliveries(conn: &mut Connection, workspace_id: &str, now_ms: i64) -> Result<()> {
    set_delivery_paused(conn, workspace_id, true, now_ms)
}

/// Clear the operator pause for one workspace.
///
/// Deliveries stay paused while a recovery is active; only
/// [`finish_recovery`] with the current generation ends it. The control row
/// is created if needed. Other workspaces are unaffected.
pub fn resume_deliveries(conn: &mut Connection, workspace_id: &str, now_ms: i64) -> Result<()> {
    set_delivery_paused(conn, workspace_id, false, now_ms)
}

/// Dispatch up to `limit` pending deliveries for one workspace.
///
/// If deliveries are paused for the workspace, nothing is sent and the
/// report has `paused: true`. Dispatch is paused by the operator pause, the
/// database recovery pause, an active external recovery in `control`, or a
/// stale database: recovery generations differ, or the database write epoch
/// is below the control's observed epoch. When the database is stale, the
/// report also has `stale_generation: true`, meaning the task database is
/// older than the control (restored). Otherwise each pending delivery gets an
/// attempt recorded and then the `send` callback runs with no transaction
/// open, so it may perform network I/O or coordinate with another connection.
/// Before the attempt commits, the current database write epoch is raised in
/// `control` when it is larger than the observed epoch, so a later restore of
/// state a destination has already been sent is detected. The pause state,
/// external generation and observed epoch are rechecked before every send; a
/// pause set by another connection stops the rest of the batch and sets
/// `paused`.
///
/// [`SendOutcome::Delivered`] acknowledges the delivery,
/// [`SendOutcome::Uncertain`] blocks it for review and [`SendOutcome::Retry`]
/// leaves it pending. The destination must enforce the operation ID as an
/// idempotency key, and a crash between `send` and `mark_delivered` sends the
/// delivery again on the next dispatch. A send that has already started can
/// finish after another connection pauses the workspace.
///
/// The report counts what was recorded: a delivery blocked by another
/// connection during its send counts as blocked, not delivered.
pub fn dispatch<F>(
    conn: &mut Connection,
    control: &RecoveryControl,
    workspace_id: &str,
    now_ms: i64,
    limit: i64,
    mut send: F,
) -> Result<DispatchReport>
where
    F: FnMut(&PendingDelivery) -> SendOutcome,
{
    let mut report = DispatchReport {
        delivered: 0,
        retried: 0,
        blocked: 0,
        paused: false,
        stale_generation: false,
    };
    let gate = delivery_gate(conn, control, workspace_id)?;
    if gate.paused {
        report.paused = true;
        report.stale_generation = gate.stale_generation;
        return Ok(report);
    }
    let pending = pending_deliveries(conn, workspace_id, limit)?;
    for item in &pending {
        // Another connection may pause the workspace while a send runs.
        match start_attempt(
            conn,
            control,
            workspace_id,
            &item.operation_id,
            &item.destination,
            now_ms,
        )? {
            Attempt::Recorded => {}
            Attempt::NotPending => continue,
            Attempt::Blocked { stale_generation } => {
                report.paused = true;
                report.stale_generation |= stale_generation;
                break;
            }
        }
        // The callback runs outside any transaction.
        let outcome = send(item);
        // Count what the database recorded. Another connection can block or
        // acknowledge the delivery while the callback runs.
        match outcome {
            SendOutcome::Delivered => {
                match mark_delivered(
                    conn,
                    workspace_id,
                    &item.operation_id,
                    &item.destination,
                    now_ms,
                )? {
                    DeliveryAck::Delivered => report.delivered += 1,
                    DeliveryAck::Blocked => report.blocked += 1,
                    DeliveryAck::AlreadyDelivered | DeliveryAck::Unknown => {}
                }
            }
            SendOutcome::Retry => report.retried += 1,
            SendOutcome::Uncertain => {
                if block_delivery(
                    conn,
                    workspace_id,
                    &item.operation_id,
                    &item.destination,
                    now_ms,
                )? {
                    report.blocked += 1;
                }
            }
        }
    }
    Ok(report)
}

/// Start a recovery: advance the external control generation, then pause
/// deliveries, record that generation and fence every held lease in one
/// task database transaction.
///
/// `control` must live outside task database backups; see
/// [`RecoveryControl`]. The control file first increments the generation and
/// sets `active = 1` in its own immediate transaction. If the following task
/// database transaction fails, the control stays active, so dispatch stays
/// blocked.
///
/// The recovery pause is separate from the operator pause.
/// [`resume_deliveries`] cannot end it; [`finish_recovery`] with the returned
/// generation does.
///
/// Each task with an owner has its lease cleared and its lease version
/// incremented, so any later transition with an earlier lease returns
/// [`TransitionOutcome::Stale`]. A subsequent [`claim`] obtains a higher
/// lease version. The same task database transaction raises the workspace
/// write epoch to at least the control's observed epoch, clearing epoch
/// staleness.
///
/// If the task database already records the same or a newer generation (for
/// example because two overlapping calls applied their task database writes
/// in the reverse order), this call rolls back without fencing and returns
/// an invalid-input error saying that a newer recovery superseded it. The
/// control file keeps the newest generation, so dispatch stays blocked until
/// the newest recovery finishes.
pub fn begin_recovery(
    conn: &mut Connection,
    control: &mut RecoveryControl,
    workspace_id: &str,
    now_ms: i64,
) -> Result<RecoveryFence> {
    let generation = control.advance(workspace_id, now_ms)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let changed = tx.execute(
        "INSERT INTO akidb_task_control
            (workspace_id, delivery_paused, recovery_active, recovery_generation, updated_ms)
         VALUES (?1, 0, 1, ?2, ?3)
         ON CONFLICT(workspace_id) DO UPDATE
             SET recovery_active = 1,
                 recovery_generation = excluded.recovery_generation,
                 updated_ms = excluded.updated_ms
           WHERE excluded.recovery_generation
                 > akidb_task_control.recovery_generation",
        params![workspace_id, generation, now_ms],
    )?;
    if changed != 1 {
        tx.rollback()?;
        return Err(invalid_input("a newer recovery superseded this one"));
    }
    let fenced_tasks = tx.execute(
        "UPDATE akidb_tasks
            SET lease_owner = NULL,
                lease_expires_ms = NULL,
                lease_version = lease_version + 1
          WHERE workspace_id = ?1
            AND lease_owner IS NOT NULL",
        params![workspace_id],
    )?;
    let (_, _, observed_epoch) = control.state(workspace_id)?;
    if observed_epoch > 0 {
        tx.execute(
            "INSERT INTO akidb_task_epoch (workspace_id, epoch)
             VALUES (?1, ?2)
             ON CONFLICT(workspace_id) DO UPDATE
                 SET epoch = excluded.epoch
               WHERE excluded.epoch > akidb_task_epoch.epoch",
            params![workspace_id, observed_epoch],
        )?;
    }
    tx.commit()?;
    Ok(RecoveryFence {
        workspace_id: workspace_id.to_owned(),
        generation,
        fenced_tasks: fenced_tasks as u64,
    })
}

/// End the recovery started with `expected_generation`.
///
/// Returns `true` when the external control is active at that generation
/// and the task database records the same generation, and the recovery is
/// now finished. It clears `recovery_active` in the task database first and
/// then clears `active` in `control`. It is retry-safe: if a crash happened
/// between those two writes, a repeat call with the same generation completes
/// the control write and returns `true`. Otherwise it returns `false` and
/// changes nothing: the workspace has no control row, a newer recovery
/// advanced the generation, the two generations differ, a delivery in the
/// workspace is still blocked (resolve it with [`resolve_blocked_delivery`]),
/// or this recovery already finished. Deliveries resume only if no operator
/// pause is in effect.
///
/// Call it only with the generation of a recovery manifest that the
/// `akidb-task-delivery` crate's `verify` accepted, as ADR-0006 requires.
pub fn finish_recovery(
    conn: &mut Connection,
    control: &mut RecoveryControl,
    workspace_id: &str,
    expected_generation: i64,
    now_ms: i64,
) -> Result<bool> {
    let control_tx = control
        .conn
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    let control_row: Option<(i64, i64)> = control_tx
        .query_row(
            "SELECT generation, active
               FROM akidb_recovery_control
              WHERE workspace_id = ?1",
            params![workspace_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((generation, active)) = control_row else {
        control_tx.rollback()?;
        return Ok(false);
    };
    if generation != expected_generation || active == 0 {
        control_tx.rollback()?;
        return Ok(false);
    }

    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let database_generation: Option<i64> = tx
        .query_row(
            "SELECT recovery_generation
               FROM akidb_task_control
              WHERE workspace_id = ?1",
            params![workspace_id],
            |row| row.get(0),
        )
        .optional()?;
    if database_generation != Some(expected_generation) {
        tx.rollback()?;
        control_tx.rollback()?;
        return Ok(false);
    }
    // ADR-0006 resolves every blocked delivery before the recovery manifest
    // is verified, so a blocked one means the recovery is not done.
    let blocked: i64 = tx.query_row(
        "SELECT count(*)
           FROM akidb_task_deliveries
          WHERE workspace_id = ?1 AND status = 'blocked'",
        params![workspace_id],
        |row| row.get(0),
    )?;
    if blocked != 0 {
        tx.rollback()?;
        control_tx.rollback()?;
        return Ok(false);
    }
    let changed = tx.execute(
        "UPDATE akidb_task_control
            SET recovery_active = 0,
                updated_ms = ?3
          WHERE workspace_id = ?1
            AND recovery_generation = ?2",
        params![workspace_id, expected_generation, now_ms],
    )?;
    if changed != 1 {
        tx.rollback()?;
        control_tx.rollback()?;
        return Ok(false);
    }
    tx.commit()?;
    control_tx.execute(
        "UPDATE akidb_recovery_control
            SET active = 0,
                updated_ms = ?3
          WHERE workspace_id = ?1
            AND generation = ?2
            AND active = 1",
        params![workspace_id, expected_generation, now_ms],
    )?;
    control_tx.commit()?;
    Ok(true)
}

/// Read a consistent recovery summary for one workspace in one task
/// database read transaction, together with the external control state.
///
/// `schema_version` is `1`. `max_revision` is `0` when the workspace has no
/// tasks. `delivery_paused` includes the operator pause, the database
/// recovery pause, the external active flag, a generation mismatch between
/// the task database and `control`, and a database write epoch below the
/// control's observed epoch. `destinations` holds one entry per destination
/// with any delivery row in the workspace, sorted by destination, read in the
/// same task database read transaction.
pub fn recovery_manifest(
    conn: &Connection,
    control: &RecoveryControl,
    workspace_id: &str,
) -> Result<RecoveryManifest> {
    let (external_generation, external_active, observed_epoch) = control.state(workspace_id)?;
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Deferred)?;
    let control: Option<(i64, i64, i64)> = tx
        .query_row(
            "SELECT delivery_paused, recovery_active, recovery_generation
               FROM akidb_task_control
              WHERE workspace_id = ?1",
            params![workspace_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let (operator_paused, recovery_active, recovery_generation) = control.unwrap_or((0, 0, 0));
    let (tasks, max_revision): (i64, i64) = tx.query_row(
        "SELECT COUNT(*), COALESCE(MAX(revision), 0)
           FROM akidb_tasks
          WHERE workspace_id = ?1",
        params![workspace_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let events: i64 = tx.query_row(
        "SELECT COUNT(*) FROM akidb_task_events WHERE workspace_id = ?1",
        params![workspace_id],
        |row| row.get(0),
    )?;
    let operations: i64 = tx.query_row(
        "SELECT COUNT(*) FROM akidb_task_operations WHERE workspace_id = ?1",
        params![workspace_id],
        |row| row.get(0),
    )?;
    let (pending_deliveries, blocked_deliveries, delivered_deliveries): (i64, i64, i64) = tx
        .query_row(
            "SELECT
                 COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0),
                 COALESCE(SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END), 0),
                 COALESCE(SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END), 0)
               FROM akidb_task_deliveries
              WHERE workspace_id = ?1",
            params![workspace_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
    let destinations = {
        let mut stmt = tx.prepare(
            "SELECT destination,
                    COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END), 0)
               FROM akidb_task_deliveries
              WHERE workspace_id = ?1
              GROUP BY destination
              ORDER BY destination ASC",
        )?;
        let rows = stmt.query_map(params![workspace_id], |row| {
            Ok(DestinationCounts {
                destination: row.get(0)?,
                pending: row.get(1)?,
                blocked: row.get(2)?,
                delivered: row.get(3)?,
            })
        })?;
        rows.collect::<Result<Vec<_>>>()?
    };
    let database_epoch = read_database_epoch(&tx, workspace_id)?;
    tx.commit()?;
    Ok(RecoveryManifest {
        workspace_id: workspace_id.to_owned(),
        schema_version: 1,
        recovery_generation,
        external_generation,
        observed_epoch,
        database_epoch,
        external_active,
        delivery_paused: operator_paused != 0
            || recovery_active != 0
            || external_active
            || recovery_generation != external_generation
            || database_epoch < observed_epoch,
        operator_paused: operator_paused != 0,
        recovery_active: recovery_active != 0,
        tasks,
        max_revision,
        events,
        operations,
        pending_deliveries,
        blocked_deliveries,
        delivered_deliveries,
        destinations,
    })
}

#[cfg(feature = "mvcc")]
#[path = "tasks_mvcc.rs"]
pub mod mvcc;
