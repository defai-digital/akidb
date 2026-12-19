//! Task protocol preview (ADR-0001 managed Turso MVCC slice).
//!
//! **Preview:** this module is outside the 1.0 support contract until it is
//! qualified. Its API may change in 1.x minor releases.
//!
//! This module provides the same task protocol as [`crate::tasks`] over a
//! managed [`Database`]: leased claims, fenced transitions, append-only audit
//! events, operation deduplication and pending delivery records. It installs
//! the same tables, constraints, indexes and append-only event triggers with
//! the same `SCHEMA` text, and reuses the public result types from
//! [`crate::tasks`].
//!
//! Every operation that reads before writing runs inside
//! [`Database::with_immediate_transaction`], which reserves the writer before
//! the first read. This includes claim, renew, transition (operation dedupe,
//! same-effect comparison and the conditional update), attempts, delivery
//! acknowledgements and blocking. Reserving the writer on every participating
//! path prevents write skew when a rule spans multiple rows. Read-only
//! lookups use [`Database::with_transaction`].
//!
//! Contention errors from the managed layer (see [`crate::is_contention`])
//! are returned unchanged; this module does not retry. The caller retries the
//! whole decision with a fresh snapshot.
//!
//! # Errors
//!
//! Functions return [`turso::Result`]. Common cases are:
//!
//! - [`turso::Error::Constraint`] when an insert violates a primary key,
//!   unique key, check or not-null constraint. A transition that fails this
//!   way is rolled back in full.
//! - [`turso::Error::Busy`], [`turso::Error::BusySnapshot`] or a write-write
//!   conflict when concurrent writers contend. Retry the whole operation.
//! - [`turso::Error::ToSqlConversionFailure`] for an invalid lease duration.
//!
//! # Example
//!
//! ```no_run
//! use akidb_s::{
//!     tasks::{mvcc, Delivery, Transition},
//!     turso, Database,
//! };
//!
//! # async fn demo(db: &Database) -> turso::Result<()> {
//! mvcc::install(db).await?;
//! mvcc::create_task(db, "workspace-1", "task-1", "run-1", "queued").await?;
//!
//! if let Some(lease) =
//!     mvcc::claim(db, "workspace-1", "task-1", "worker-1", 1_000, 30_000).await?
//! {
//!     mvcc::transition(
//!         db,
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
//!     )
//!     .await?;
//! }
//! # Ok(())
//! # }
//! ```

use crate::{
    tasks::{
        CommittedOperation, DeliveryAck, Lease, PendingDelivery, Transition, TransitionOutcome,
        SCHEMA,
    },
    turso, Database, Session,
};

fn invalid_input(message: &'static str) -> turso::Error {
    turso::Error::ToSqlConversionFailure(Box::new(std::io::Error::new(
        std::io::ErrorKind::InvalidInput,
        message,
    )))
}

/// Install the task protocol tables and triggers. Safe to call repeatedly.
pub async fn install(db: &Database) -> turso::Result<()> {
    let session = db.connect().await?;
    session.execute_batch(SCHEMA).await
}

/// Create a task at revision 1. Returns `false` if it already exists.
pub async fn create_task(
    db: &Database,
    workspace_id: &str,
    task_id: &str,
    run_id: &str,
    initial_state: &str,
) -> turso::Result<bool> {
    db.with_immediate_transaction(async |tx| {
        let changed = tx
            .execute(
                "INSERT OR IGNORE INTO akidb_tasks
                    (workspace_id, task_id, run_id, state, revision)
                 VALUES (?1, ?2, ?3, ?4, 1)",
                (workspace_id, task_id, run_id, initial_state),
            )
            .await?;
        Ok(changed == 1)
    })
    .await
}

/// Claim a task when it has no owner or its lease has expired.
///
/// Returns `None` when another live lease holds the task.
pub async fn claim(
    db: &Database,
    workspace_id: &str,
    task_id: &str,
    worker: &str,
    now_ms: i64,
    lease_ms: i64,
) -> turso::Result<Option<Lease>> {
    if lease_ms <= 0 {
        return Err(invalid_input("lease_ms must be positive"));
    }
    let expires_ms = now_ms.saturating_add(lease_ms);
    db.with_immediate_transaction(async |tx| {
        let changed = tx
            .execute(
                "UPDATE akidb_tasks
                    SET lease_owner = ?3,
                        lease_version = lease_version + 1,
                        lease_expires_ms = ?4
                  WHERE workspace_id = ?1
                    AND task_id = ?2
                    AND (lease_owner IS NULL OR lease_expires_ms <= ?5)",
                (workspace_id, task_id, worker, expires_ms, now_ms),
            )
            .await?;
        if changed == 0 {
            return Ok(None);
        }
        let row = tx
            .prepare(
                "SELECT run_id, lease_version, lease_expires_ms, revision
                   FROM akidb_tasks
                  WHERE workspace_id = ?1 AND task_id = ?2",
            )
            .await?
            .query_row((workspace_id, task_id))
            .await?;
        Ok(Some(Lease {
            workspace_id: workspace_id.to_owned(),
            task_id: task_id.to_owned(),
            run_id: row.get(0)?,
            owner: worker.to_owned(),
            lease_version: row.get(1)?,
            expires_ms: row.get(2)?,
            revision: row.get(3)?,
        }))
    })
    .await
}

/// Renew a lease. Only the current owner with the same lease version and an
/// unexpired lease can renew; otherwise returns `None`.
pub async fn renew(
    db: &Database,
    lease: &Lease,
    now_ms: i64,
    lease_ms: i64,
) -> turso::Result<Option<Lease>> {
    if lease_ms <= 0 {
        return Err(invalid_input("lease_ms must be positive"));
    }
    let expires_ms = now_ms.saturating_add(lease_ms);
    db.with_immediate_transaction(async |tx| {
        let changed = tx
            .execute(
                "UPDATE akidb_tasks
                    SET lease_expires_ms = ?5
                  WHERE workspace_id = ?1
                    AND task_id = ?2
                    AND lease_owner = ?3
                    AND lease_version = ?4
                    AND lease_expires_ms > ?6
                    AND run_id = ?7",
                (
                    lease.workspace_id.as_str(),
                    lease.task_id.as_str(),
                    lease.owner.as_str(),
                    lease.lease_version,
                    expires_ms,
                    now_ms,
                    lease.run_id.as_str(),
                ),
            )
            .await?;
        if changed == 0 {
            return Ok(None);
        }
        let revision: i64 = tx
            .prepare("SELECT revision FROM akidb_tasks WHERE workspace_id = ?1 AND task_id = ?2")
            .await?
            .query_row((lease.workspace_id.as_str(), lease.task_id.as_str()))
            .await?
            .get(0)?;
        let mut renewed = lease.clone();
        renewed.expires_ms = expires_ms;
        renewed.revision = revision;
        Ok(Some(renewed))
    })
    .await
}

/// Commit a fenced task transition in one immediate transaction.
///
/// If the operation is already recorded for this task, returns
/// [`TransitionOutcome::AlreadyCommitted`] without writing anything. If it is
/// recorded for another task in the workspace, returns
/// [`TransitionOutcome::ConflictingOperation`], also without writing.
/// Otherwise the task update, audit event, operation record and pending
/// deliveries commit together or not at all.
pub async fn transition(
    db: &Database,
    lease: &Lease,
    transition: &Transition,
    now_ms: i64,
) -> turso::Result<TransitionOutcome> {
    db.with_immediate_transaction(async |tx| {
        let existing = {
            let mut rows = tx
                .query(
                    "SELECT revision, task_id
                       FROM akidb_task_operations
                      WHERE workspace_id = ?1 AND operation_id = ?2",
                    (
                        lease.workspace_id.as_str(),
                        transition.operation_id.as_str(),
                    ),
                )
                .await?;
            match rows.next().await? {
                Some(row) => Some((row.get::<i64>(0)?, row.get::<String>(1)?)),
                None => None,
            }
        };
        if let Some((revision, task_id)) = existing {
            // A lost acknowledgement retries the same transition. A key reused
            // for another task, or with a different event or deliveries, is a
            // conflicting duplicate, not a retry.
            let same = task_id == lease.task_id && same_effect(tx, lease, transition).await?;
            return Ok(if same {
                TransitionOutcome::AlreadyCommitted { revision }
            } else {
                TransitionOutcome::ConflictingOperation { task_id }
            });
        }

        let changed = tx
            .execute(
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
                (
                    transition.new_state.as_str(),
                    transition.checkpoint.as_deref(),
                    lease.workspace_id.as_str(),
                    lease.task_id.as_str(),
                    transition.expected_revision,
                    lease.owner.as_str(),
                    lease.lease_version,
                    now_ms,
                    lease.run_id.as_str(),
                ),
            )
            .await?;
        if changed == 0 {
            let current = {
                let mut rows = tx
                    .query(
                        "SELECT revision, lease_version
                           FROM akidb_tasks
                          WHERE workspace_id = ?1 AND task_id = ?2",
                        (lease.workspace_id.as_str(), lease.task_id.as_str()),
                    )
                    .await?;
                match rows.next().await? {
                    Some(row) => Some((row.get::<i64>(0)?, row.get::<i64>(1)?)),
                    None => None,
                }
            };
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
            (
                lease.workspace_id.as_str(),
                transition.event_id.as_str(),
                lease.task_id.as_str(),
                lease.run_id.as_str(),
                transition.attempt_id.as_str(),
                transition.sequence,
                transition.operation_id.as_str(),
                transition.kind.as_str(),
                transition.payload.as_str(),
                now_ms,
            ),
        )
        .await?;
        tx.execute(
            "INSERT INTO akidb_task_operations
                (workspace_id, operation_id, task_id, revision, event_id)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            (
                lease.workspace_id.as_str(),
                transition.operation_id.as_str(),
                lease.task_id.as_str(),
                new_revision,
                transition.event_id.as_str(),
            ),
        )
        .await?;
        for delivery in &transition.deliveries {
            tx.execute(
                "INSERT INTO akidb_task_deliveries
                    (workspace_id, operation_id, destination, task_id, payload,
                     status, attempts, updated_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'pending', 0, ?6)",
                (
                    lease.workspace_id.as_str(),
                    transition.operation_id.as_str(),
                    delivery.destination.as_str(),
                    lease.task_id.as_str(),
                    delivery.payload.as_str(),
                    now_ms,
                ),
            )
            .await?;
        }
        Ok(TransitionOutcome::Committed {
            revision: new_revision,
        })
    })
    .await
}

// Compare a retried transition with the event and deliveries recorded under
// its operation ID. State and checkpoint can change after the commit, so the
// recorded event and deliveries identify the original effect.
async fn same_effect(tx: &Session, lease: &Lease, transition: &Transition) -> turso::Result<bool> {
    let event = {
        let mut rows = tx
            .query(
                "SELECT e.event_id, e.sequence, e.kind, e.payload
                   FROM akidb_task_operations o
                   JOIN akidb_task_events e
                     ON e.workspace_id = o.workspace_id AND e.event_id = o.event_id
                  WHERE o.workspace_id = ?1 AND o.operation_id = ?2",
                (
                    lease.workspace_id.as_str(),
                    transition.operation_id.as_str(),
                ),
            )
            .await?;
        match rows.next().await? {
            Some(row) => Some((
                row.get::<String>(0)?,
                row.get::<i64>(1)?,
                row.get::<String>(2)?,
                row.get::<String>(3)?,
            )),
            None => None,
        }
    };
    let expected = (
        transition.event_id.clone(),
        transition.sequence,
        transition.kind.clone(),
        transition.payload.clone(),
    );
    if event.as_ref() != Some(&expected) {
        return Ok(false);
    }
    let stored = {
        let mut rows = tx
            .query(
                "SELECT destination, payload
                   FROM akidb_task_deliveries
                  WHERE workspace_id = ?1 AND operation_id = ?2
                  ORDER BY destination",
                (
                    lease.workspace_id.as_str(),
                    transition.operation_id.as_str(),
                ),
            )
            .await?;
        let mut values = Vec::new();
        while let Some(row) = rows.next().await? {
            values.push((row.get::<String>(0)?, row.get::<String>(1)?));
        }
        values
    };
    let mut requested: Vec<(String, String)> = transition
        .deliveries
        .iter()
        .map(|d| (d.destination.clone(), d.payload.clone()))
        .collect();
    requested.sort();
    Ok(stored == requested)
}

/// Look up a committed operation in one workspace.
pub async fn lookup_operation(
    db: &Database,
    workspace_id: &str,
    operation_id: &str,
) -> turso::Result<Option<CommittedOperation>> {
    db.with_transaction(async |tx| {
        let mut rows = tx
            .query(
                "SELECT workspace_id, operation_id, task_id, revision, event_id
                   FROM akidb_task_operations
                  WHERE workspace_id = ?1 AND operation_id = ?2",
                (workspace_id, operation_id),
            )
            .await?;
        match rows.next().await? {
            Some(row) => Ok(Some(CommittedOperation {
                workspace_id: row.get(0)?,
                operation_id: row.get(1)?,
                task_id: row.get(2)?,
                revision: row.get(3)?,
                event_id: row.get(4)?,
            })),
            None => Ok(None),
        }
    })
    .await
}

/// Read pending deliveries ordered by `(updated_ms, operation_id, destination)`.
pub async fn pending_deliveries(
    db: &Database,
    workspace_id: &str,
    limit: i64,
) -> turso::Result<Vec<PendingDelivery>> {
    // SQLite treats a negative LIMIT as unbounded.
    if limit <= 0 {
        return Ok(Vec::new());
    }
    db.with_transaction(async |tx| {
        let mut rows = tx
            .query(
                "SELECT workspace_id, operation_id, destination, task_id, payload,
                        status, attempts, updated_ms
                   FROM akidb_task_deliveries
                  WHERE workspace_id = ?1 AND status = 'pending'
                  ORDER BY updated_ms ASC, operation_id ASC, destination ASC
                  LIMIT ?2",
                (workspace_id, limit),
            )
            .await?;
        let mut deliveries = Vec::new();
        while let Some(row) = rows.next().await? {
            deliveries.push(PendingDelivery {
                workspace_id: row.get(0)?,
                operation_id: row.get(1)?,
                destination: row.get(2)?,
                task_id: row.get(3)?,
                payload: row.get(4)?,
                status: row.get(5)?,
                attempts: row.get(6)?,
                updated_ms: row.get(7)?,
            });
        }
        Ok(deliveries)
    })
    .await
}

/// Increment the attempt count of a pending delivery and record the attempt
/// time. Returns `false`, changing nothing, when the delivery is unknown,
/// delivered or blocked.
pub async fn record_attempt(
    db: &Database,
    workspace_id: &str,
    operation_id: &str,
    destination: &str,
    now_ms: i64,
) -> turso::Result<bool> {
    db.with_immediate_transaction(async |tx| {
        let changed = tx
            .execute(
                "UPDATE akidb_task_deliveries
                    SET attempts = attempts + 1,
                        updated_ms = ?4
                  WHERE workspace_id = ?1
                    AND operation_id = ?2
                    AND destination = ?3
                    AND status = 'pending'",
                (workspace_id, operation_id, destination, now_ms),
            )
            .await?;
        Ok(changed == 1)
    })
    .await
}

/// Acknowledge a delivery idempotently.
///
/// Returns [`DeliveryAck::Delivered`] the first time and
/// [`DeliveryAck::AlreadyDelivered`] on repeats. Blocked deliveries return
/// [`DeliveryAck::Blocked`] and unknown deliveries return
/// [`DeliveryAck::Unknown`]; neither changes any row.
pub async fn mark_delivered(
    db: &Database,
    workspace_id: &str,
    operation_id: &str,
    destination: &str,
    now_ms: i64,
) -> turso::Result<DeliveryAck> {
    db.with_immediate_transaction(async |tx| {
        let status = {
            let mut rows = tx
                .query(
                    "SELECT status
                       FROM akidb_task_deliveries
                      WHERE workspace_id = ?1
                        AND operation_id = ?2
                        AND destination = ?3",
                    (workspace_id, operation_id, destination),
                )
                .await?;
            match rows.next().await? {
                Some(row) => Some(row.get::<String>(0)?),
                None => None,
            }
        };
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
                    (workspace_id, operation_id, destination, now_ms),
                )
                .await?;
                DeliveryAck::Delivered
            }
            Some("delivered") => DeliveryAck::AlreadyDelivered,
            Some("blocked") => DeliveryAck::Blocked,
            Some(_) => DeliveryAck::Unknown,
        };
        Ok(ack)
    })
    .await
}

/// Move a pending delivery to blocked for review.
///
/// Returns `true` when a pending row changed to blocked and `false`
/// otherwise.
pub async fn block_delivery(
    db: &Database,
    workspace_id: &str,
    operation_id: &str,
    destination: &str,
    now_ms: i64,
) -> turso::Result<bool> {
    db.with_immediate_transaction(async |tx| {
        let changed = tx
            .execute(
                "UPDATE akidb_task_deliveries
                    SET status = 'blocked',
                        updated_ms = ?4
                  WHERE workspace_id = ?1
                    AND operation_id = ?2
                    AND destination = ?3
                    AND status = 'pending'",
                (workspace_id, operation_id, destination, now_ms),
            )
            .await?;
        Ok(changed == 1)
    })
    .await
}
