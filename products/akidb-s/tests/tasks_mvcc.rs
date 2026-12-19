use akidb_s::{
    is_contention,
    tasks::{mvcc, Delivery, DeliveryAck, Lease, Transition, TransitionOutcome},
    turso, Database, WritePolicy,
};
use anyhow::Result;
use futures_executor::block_on;
use std::{sync::Barrier, thread, time::Duration};

const POLICIES: [WritePolicy; 2] = [WritePolicy::Automatic, WritePolicy::Immediate];

fn delivery(destination: &str) -> Delivery {
    Delivery {
        destination: destination.to_owned(),
        payload: format!("{{\"destination\":\"{destination}\"}}"),
    }
}

fn transition(
    operation_id: &str,
    event_id: &str,
    sequence: i64,
    expected_revision: i64,
    new_state: &str,
) -> Transition {
    Transition {
        attempt_id: "attempt-1".to_owned(),
        operation_id: operation_id.to_owned(),
        expected_revision,
        new_state: new_state.to_owned(),
        checkpoint: None,
        event_id: event_id.to_owned(),
        sequence,
        kind: "state_changed".to_owned(),
        payload: "{}".to_owned(),
        deliveries: Vec::new(),
    }
}

async fn scalar(db: &Database, sql: &str) -> turso::Result<i64> {
    db.with_transaction(async |tx| {
        let value = tx.prepare(sql).await?.query_row(()).await?.get::<i64>(0)?;
        Ok(value)
    })
    .await
}

async fn count(db: &Database, table: &str) -> Result<i64> {
    let sql = match table {
        "akidb_tasks" => "SELECT COUNT(*) FROM akidb_tasks",
        "akidb_task_events" => "SELECT COUNT(*) FROM akidb_task_events",
        "akidb_task_operations" => "SELECT COUNT(*) FROM akidb_task_operations",
        "akidb_task_deliveries" => "SELECT COUNT(*) FROM akidb_task_deliveries",
        other => anyhow::bail!("unexpected table {other}"),
    };
    Ok(scalar(db, sql).await?)
}

type TaskSnapshot = (
    String,
    i64,
    Option<String>,
    i64,
    Option<String>,
    i64,
    Option<i64>,
);

async fn task_snapshot(db: &Database, workspace_id: &str, task_id: &str) -> Result<TaskSnapshot> {
    Ok(db
        .with_transaction(async |tx| {
            let row = tx
                .prepare(
                    "SELECT state, revision, checkpoint, checkpoint_version,
                            lease_owner, lease_version, lease_expires_ms
                       FROM akidb_tasks
                      WHERE workspace_id = ?1 AND task_id = ?2",
                )
                .await?
                .query_row((workspace_id, task_id))
                .await?;
            Ok::<_, turso::Error>((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
                row.get(6)?,
            ))
        })
        .await?)
}

async fn delivery_row(
    db: &Database,
    workspace_id: &str,
    operation_id: &str,
    destination: &str,
) -> Result<(String, i64, i64)> {
    Ok(db
        .with_transaction(async |tx| {
            let row = tx
                .prepare(
                    "SELECT status, attempts, updated_ms
                       FROM akidb_task_deliveries
                      WHERE workspace_id = ?1 AND operation_id = ?2 AND destination = ?3",
                )
                .await?
                .query_row((workspace_id, operation_id, destination))
                .await?;
            Ok::<_, turso::Error>((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .await?)
}

async fn retry_claim(
    db: &Database,
    workspace_id: &str,
    task_id: &str,
    worker: &str,
) -> Result<Option<Lease>> {
    for _ in 0..10_000 {
        match mvcc::claim(db, workspace_id, task_id, worker, 1_000, 5_000).await {
            Ok(lease) => return Ok(lease),
            Err(error) if is_contention(&error) => {
                futures_timer::Delay::new(Duration::from_micros(100)).await;
            }
            Err(error) => return Err(error.into()),
        }
    }
    anyhow::bail!("claim did not finish after contention retries")
}

#[test]
fn claim_race_has_exactly_one_winner() -> Result<()> {
    for policy in POLICIES {
        block_on(claim_race(policy))?;
    }
    Ok(())
}

async fn claim_race(policy: WritePolicy) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = Database::open(dir.path().join("race.db"))
        .await?
        .with_write_policy(policy);
    mvcc::install(&db).await?;

    for round in 0..10 {
        let task_id = format!("race-{round}");
        assert!(mvcc::create_task(&db, "ws", &task_id, "run-1", "ready").await?);

        let start = Barrier::new(8);
        let results = thread::scope(|scope| -> Result<Vec<Option<Lease>>> {
            let handles: Vec<_> = (0..8)
                .map(|worker| {
                    let db = &db;
                    let start = &start;
                    let task_id = &task_id;
                    scope.spawn(move || -> Result<Option<Lease>> {
                        start.wait();
                        let owner = format!("worker-{worker}");
                        block_on(retry_claim(db, "ws", task_id, &owner))
                    })
                })
                .collect();
            let mut results = Vec::with_capacity(handles.len());
            for handle in handles {
                results.push(handle.join().expect("claim worker panicked")?);
            }
            Ok(results)
        })?;
        let winners = results.iter().filter(|lease| lease.is_some()).count();
        assert_eq!(winners, 1, "policy {policy:?} round {round}");
    }
    Ok(())
}

#[test]
fn takeover_fences_the_old_lease() -> Result<()> {
    for policy in POLICIES {
        block_on(takeover(policy))?;
    }
    Ok(())
}

async fn takeover(policy: WritePolicy) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = Database::open(dir.path().join("takeover.db"))
        .await?
        .with_write_policy(policy);
    mvcc::install(&db).await?;
    assert!(mvcc::create_task(&db, "ws", "task-1", "run-1", "queued").await?);

    let lease_a = mvcc::claim(&db, "ws", "task-1", "worker-a", 1_000, 100)
        .await?
        .expect("worker A should claim the task");
    assert_eq!(lease_a.lease_version, 1);
    assert_eq!(lease_a.expires_ms, 1_100);

    let lease_b = mvcc::claim(&db, "ws", "task-1", "worker-b", 1_100, 1_000)
        .await?
        .expect("worker B should take over the expired lease");
    assert_eq!(lease_b.lease_version, 2);
    assert_eq!(lease_b.owner, "worker-b");

    let before = task_snapshot(&db, "ws", "task-1").await?;
    let mut stale = transition("op-a", "evt-a", 1, lease_a.revision, "running");
    stale.checkpoint = Some("cp-a".to_owned());
    stale.deliveries = vec![delivery("retrieval")];
    let outcome = mvcc::transition(&db, &lease_a, &stale, 1_150).await?;
    assert_eq!(
        outcome,
        TransitionOutcome::Stale {
            current_revision: 1,
            current_lease_version: 2,
        }
    );
    assert_eq!(task_snapshot(&db, "ws", "task-1").await?, before);
    assert_eq!(count(&db, "akidb_tasks").await?, 1);
    assert_eq!(count(&db, "akidb_task_events").await?, 0);
    assert_eq!(count(&db, "akidb_task_operations").await?, 0);
    assert_eq!(count(&db, "akidb_task_deliveries").await?, 0);
    Ok(())
}

#[test]
fn lost_acknowledgement_and_conflicting_effects() -> Result<()> {
    for policy in POLICIES {
        block_on(lost_acknowledgement(policy))?;
    }
    Ok(())
}

async fn lost_acknowledgement(policy: WritePolicy) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = Database::open(dir.path().join("lost.db"))
        .await?
        .with_write_policy(policy);
    mvcc::install(&db).await?;
    assert!(mvcc::create_task(&db, "ws", "task-1", "run-1", "queued").await?);
    let lease = mvcc::claim(&db, "ws", "task-1", "worker-a", 1_000, 5_000)
        .await?
        .expect("claim should succeed");

    let mut first = transition("op-1", "evt-1", 1, lease.revision, "done");
    first.deliveries = vec![delivery("retrieval"), delivery("memory")];
    assert_eq!(
        mvcc::transition(&db, &lease, &first, 1_100).await?,
        TransitionOutcome::Committed { revision: 2 }
    );

    // A retry after a lost acknowledgement resends the same transition,
    // with its deliveries in any order.
    let mut retry = first.clone();
    retry.deliveries.reverse();
    assert_eq!(
        mvcc::transition(&db, &lease, &retry, 1_200).await?,
        TransitionOutcome::AlreadyCommitted { revision: 2 }
    );

    // Reusing the key for a different effect is a conflict, not a retry.
    let mut different = transition("op-1", "evt-2", 2, 2, "other");
    different.deliveries = vec![delivery("analytics")];
    let mut changed_payload = first.clone();
    changed_payload.deliveries[0].payload = "{}".to_owned();
    for conflict in [different, changed_payload] {
        assert_eq!(
            mvcc::transition(&db, &lease, &conflict, 1_300).await?,
            TransitionOutcome::ConflictingOperation {
                task_id: "task-1".to_owned(),
            }
        );
    }

    assert_eq!(count(&db, "akidb_task_events").await?, 1);
    assert_eq!(count(&db, "akidb_task_operations").await?, 1);
    assert_eq!(count(&db, "akidb_task_deliveries").await?, 2);
    let snapshot = task_snapshot(&db, "ws", "task-1").await?;
    assert_eq!(snapshot.0, "done");
    assert_eq!(snapshot.1, 2);
    let operation = mvcc::lookup_operation(&db, "ws", "op-1")
        .await?
        .expect("operation should be recorded");
    assert_eq!(operation.workspace_id, "ws");
    assert_eq!(operation.operation_id, "op-1");
    assert_eq!(operation.task_id, "task-1");
    assert_eq!(operation.revision, 2);
    assert_eq!(operation.event_id, "evt-1");

    // The same operation ID used on another task is also a conflict.
    assert!(mvcc::create_task(&db, "ws", "task-2", "run-2", "queued").await?);
    let other = mvcc::claim(&db, "ws", "task-2", "worker-b", 1_000, 5_000)
        .await?
        .expect("claim should succeed");
    let before = task_snapshot(&db, "ws", "task-2").await?;
    assert_eq!(
        mvcc::transition(
            &db,
            &other,
            &transition("op-1", "evt-2", 1, other.revision, "done"),
            1_400,
        )
        .await?,
        TransitionOutcome::ConflictingOperation {
            task_id: "task-1".to_owned(),
        }
    );
    assert_eq!(task_snapshot(&db, "ws", "task-2").await?, before);
    assert_eq!(count(&db, "akidb_task_events").await?, 1);
    assert_eq!(count(&db, "akidb_task_operations").await?, 1);
    Ok(())
}

#[test]
fn transition_rolls_back_on_duplicate_delivery_destination() -> Result<()> {
    for policy in POLICIES {
        block_on(rollback_duplicate_delivery(policy))?;
    }
    Ok(())
}

async fn rollback_duplicate_delivery(policy: WritePolicy) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = Database::open(dir.path().join("rollback.db"))
        .await?
        .with_write_policy(policy);
    mvcc::install(&db).await?;
    assert!(mvcc::create_task(&db, "ws", "task-1", "run-1", "queued").await?);
    let lease = mvcc::claim(&db, "ws", "task-1", "worker-a", 1_000, 5_000)
        .await?
        .expect("claim should succeed");
    let before = task_snapshot(&db, "ws", "task-1").await?;

    let mut failing = transition("op-1", "evt-1", 1, lease.revision, "running");
    failing.checkpoint = Some("cp-1".to_owned());
    failing.deliveries = vec![delivery("retrieval"), delivery("retrieval")];
    let error = mvcc::transition(&db, &lease, &failing, 1_100)
        .await
        .unwrap_err();
    assert!(
        matches!(error, turso::Error::Constraint(_)),
        "unexpected error: {error:?}"
    );

    assert_eq!(task_snapshot(&db, "ws", "task-1").await?, before);
    assert_eq!(count(&db, "akidb_task_events").await?, 0);
    assert_eq!(count(&db, "akidb_task_operations").await?, 0);
    assert_eq!(count(&db, "akidb_task_deliveries").await?, 0);
    assert!(mvcc::lookup_operation(&db, "ws", "op-1").await?.is_none());
    Ok(())
}

#[test]
fn delivery_acknowledgements_are_idempotent_and_respect_blocked() -> Result<()> {
    for policy in POLICIES {
        block_on(delivery_acknowledgements(policy))?;
    }
    Ok(())
}

async fn delivery_acknowledgements(policy: WritePolicy) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = Database::open(dir.path().join("acks.db"))
        .await?
        .with_write_policy(policy);
    mvcc::install(&db).await?;
    assert!(mvcc::create_task(&db, "ws", "task-1", "run-1", "queued").await?);
    let lease = mvcc::claim(&db, "ws", "task-1", "worker-a", 1_000, 5_000)
        .await?
        .expect("claim should succeed");
    let mut start = transition("op-1", "evt-1", 1, lease.revision, "done");
    start.deliveries = vec![delivery("retrieval"), delivery("memory")];
    assert_eq!(
        mvcc::transition(&db, &lease, &start, 1_100).await?,
        TransitionOutcome::Committed { revision: 2 }
    );

    assert_eq!(
        mvcc::mark_delivered(&db, "ws", "op-1", "retrieval", 2_000).await?,
        DeliveryAck::Delivered
    );
    let after_first = delivery_row(&db, "ws", "op-1", "retrieval").await?;
    assert_eq!(after_first, ("delivered".to_owned(), 0, 2_000));

    assert_eq!(
        mvcc::mark_delivered(&db, "ws", "op-1", "retrieval", 3_000).await?,
        DeliveryAck::AlreadyDelivered
    );
    assert_eq!(
        delivery_row(&db, "ws", "op-1", "retrieval").await?,
        after_first
    );
    assert!(!mvcc::block_delivery(&db, "ws", "op-1", "retrieval", 3_500).await?);
    assert_eq!(
        delivery_row(&db, "ws", "op-1", "retrieval").await?,
        after_first
    );

    assert!(mvcc::record_attempt(&db, "ws", "op-1", "memory", 1_500).await?);
    assert_eq!(
        delivery_row(&db, "ws", "op-1", "memory").await?,
        ("pending".to_owned(), 1, 1_500)
    );
    assert!(mvcc::block_delivery(&db, "ws", "op-1", "memory", 4_000).await?);
    let blocked = delivery_row(&db, "ws", "op-1", "memory").await?;
    assert_eq!(blocked, ("blocked".to_owned(), 1, 4_000));
    assert_eq!(
        mvcc::mark_delivered(&db, "ws", "op-1", "memory", 5_000).await?,
        DeliveryAck::Blocked
    );
    assert_eq!(delivery_row(&db, "ws", "op-1", "memory").await?, blocked);
    assert!(!mvcc::block_delivery(&db, "ws", "op-1", "memory", 5_500).await?);

    // A late attempt changes neither a delivered nor a blocked row.
    assert!(!mvcc::record_attempt(&db, "ws", "op-1", "retrieval", 7_000).await?);
    assert!(!mvcc::record_attempt(&db, "ws", "op-1", "memory", 7_000).await?);
    assert!(!mvcc::record_attempt(&db, "ws", "op-1", "missing", 7_000).await?);
    assert_eq!(
        delivery_row(&db, "ws", "op-1", "retrieval").await?,
        after_first
    );
    assert_eq!(delivery_row(&db, "ws", "op-1", "memory").await?, blocked);
    assert_eq!(
        mvcc::mark_delivered(&db, "ws", "op-1", "missing", 6_000).await?,
        DeliveryAck::Unknown
    );
    assert!(mvcc::pending_deliveries(&db, "ws", 10).await?.is_empty());
    Ok(())
}

#[test]
fn workspaces_are_isolated() -> Result<()> {
    for policy in POLICIES {
        block_on(workspace_isolation(policy))?;
    }
    Ok(())
}

async fn workspace_isolation(policy: WritePolicy) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = Database::open(dir.path().join("workspaces.db"))
        .await?
        .with_write_policy(policy);
    mvcc::install(&db).await?;
    assert!(mvcc::create_task(&db, "ws-a", "shared", "run-a", "queued-a").await?);
    assert!(mvcc::create_task(&db, "ws-b", "shared", "run-b", "queued-b").await?);

    let lease_a = mvcc::claim(&db, "ws-a", "shared", "worker-a", 1_000, 5_000)
        .await?
        .expect("workspace A claim should succeed");
    let lease_b = mvcc::claim(&db, "ws-b", "shared", "worker-b", 1_000, 5_000)
        .await?
        .expect("workspace B claim should succeed");
    assert_eq!(lease_a.run_id, "run-a");
    assert_eq!(lease_b.run_id, "run-b");

    let mut first_a = transition("op-1", "evt-a", 1, lease_a.revision, "done-a");
    first_a.deliveries = vec![delivery("dest-a")];
    assert_eq!(
        mvcc::transition(&db, &lease_a, &first_a, 1_100).await?,
        TransitionOutcome::Committed { revision: 2 }
    );
    assert!(mvcc::lookup_operation(&db, "ws-a", "op-1").await?.is_some());
    assert!(mvcc::lookup_operation(&db, "ws-b", "op-1").await?.is_none());
    assert_eq!(task_snapshot(&db, "ws-b", "shared").await?.0, "queued-b");
    assert_eq!(task_snapshot(&db, "ws-b", "shared").await?.1, 1);

    let mut first_b = transition("op-1", "evt-b", 1, lease_b.revision, "done-b");
    first_b.deliveries = vec![delivery("dest-b")];
    assert_eq!(
        mvcc::transition(&db, &lease_b, &first_b, 1_200).await?,
        TransitionOutcome::Committed { revision: 2 }
    );
    assert_eq!(task_snapshot(&db, "ws-a", "shared").await?.0, "done-a");
    assert_eq!(task_snapshot(&db, "ws-b", "shared").await?.0, "done-b");

    let operation_a = mvcc::lookup_operation(&db, "ws-a", "op-1")
        .await?
        .expect("workspace A operation should exist");
    assert_eq!(operation_a.event_id, "evt-a");
    let operation_b = mvcc::lookup_operation(&db, "ws-b", "op-1")
        .await?
        .expect("workspace B operation should exist");
    assert_eq!(operation_b.event_id, "evt-b");

    let pending_a = mvcc::pending_deliveries(&db, "ws-a", 10).await?;
    assert_eq!(pending_a.len(), 1);
    assert_eq!(pending_a[0].destination, "dest-a");
    assert_eq!(pending_a[0].workspace_id, "ws-a");
    let pending_b = mvcc::pending_deliveries(&db, "ws-b", 10).await?;
    assert_eq!(pending_b.len(), 1);
    assert_eq!(pending_b[0].destination, "dest-b");
    assert_eq!(pending_b[0].workspace_id, "ws-b");
    Ok(())
}

// One fenced transition decision that also enforces a workspace rule spanning
// several rows: at most one task may be running per workspace. The shared
// read and the conditional update live in the same immediate transaction.
async fn try_start_task(db: &Database, lease: &Lease, now_ms: i64) -> turso::Result<bool> {
    db.with_immediate_transaction(async |tx| {
        let running = tx
            .prepare(
                "SELECT COUNT(*)
                   FROM akidb_tasks
                  WHERE workspace_id = ?1 AND state = 'running'",
            )
            .await?
            .query_row((lease.workspace_id.as_str(),))
            .await?
            .get::<i64>(0)?;
        if running > 0 {
            return Ok(false);
        }
        let changed = tx
            .execute(
                "UPDATE akidb_tasks
                    SET state = 'running',
                        revision = revision + 1,
                        checkpoint = ?1,
                        checkpoint_version = checkpoint_version + 1
                  WHERE workspace_id = ?2
                    AND task_id = ?3
                    AND revision = ?4
                    AND lease_owner = ?5
                    AND lease_version = ?6
                    AND lease_expires_ms > ?7
                    AND run_id = ?8",
                (
                    "cp",
                    lease.workspace_id.as_str(),
                    lease.task_id.as_str(),
                    lease.revision,
                    lease.owner.as_str(),
                    lease.lease_version,
                    now_ms,
                    lease.run_id.as_str(),
                ),
            )
            .await?;
        if changed != 1 {
            return Ok(false);
        }
        let event_id = format!("evt-{}", lease.task_id);
        let operation_id = format!("op-{}", lease.task_id);
        tx.execute(
            "INSERT INTO akidb_task_events
                (workspace_id, event_id, task_id, run_id, attempt_id, sequence,
                 operation_id, kind, payload, recorded_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            (
                lease.workspace_id.as_str(),
                event_id.as_str(),
                lease.task_id.as_str(),
                lease.run_id.as_str(),
                "attempt-1",
                1_i64,
                operation_id.as_str(),
                "started",
                "{}",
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
                operation_id.as_str(),
                lease.task_id.as_str(),
                lease.revision + 1,
                event_id.as_str(),
            ),
        )
        .await?;
        Ok(true)
    })
    .await
}

#[test]
fn immediate_decisions_prevent_write_skew() -> Result<()> {
    for policy in POLICIES {
        block_on(write_skew_guard(policy))?;
    }
    Ok(())
}

async fn write_skew_guard(policy: WritePolicy) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = Database::open(dir.path().join("skew.db"))
        .await?
        .with_write_policy(policy);
    mvcc::install(&db).await?;
    assert!(mvcc::create_task(&db, "ws", "task-1", "run-1", "queued").await?);
    assert!(mvcc::create_task(&db, "ws", "task-2", "run-2", "queued").await?);
    let lease_1 = mvcc::claim(&db, "ws", "task-1", "worker-1", 1_000, 5_000)
        .await?
        .expect("claim task-1");
    let lease_2 = mvcc::claim(&db, "ws", "task-2", "worker-2", 1_000, 5_000)
        .await?
        .expect("claim task-2");

    let start = Barrier::new(2);
    let results = thread::scope(|scope| -> Result<Vec<bool>> {
        let handles: Vec<_> = [&lease_1, &lease_2]
            .into_iter()
            .map(|lease| {
                let db = &db;
                let start = &start;
                scope.spawn(move || -> Result<bool> {
                    start.wait();
                    for _ in 0..10_000 {
                        match block_on(try_start_task(db, lease, 1_100)) {
                            Ok(started) => return Ok(started),
                            Err(error) if is_contention(&error) => {
                                thread::sleep(Duration::from_micros(100));
                            }
                            Err(error) => return Err(error.into()),
                        }
                    }
                    anyhow::bail!("start did not finish after contention retries");
                })
            })
            .collect();
        let mut results = Vec::with_capacity(handles.len());
        for handle in handles {
            results.push(handle.join().expect("worker panicked")?);
        }
        Ok(results)
    })?;

    let started = results.iter().filter(|started| **started).count();
    assert_eq!(started, 1, "policy {policy:?}");
    let state_1 = task_snapshot(&db, "ws", "task-1").await?.0;
    let state_2 = task_snapshot(&db, "ws", "task-2").await?.0;
    assert!(
        (state_1 == "running") ^ (state_2 == "running"),
        "policy {policy:?}: {state_1}, {state_2}"
    );
    assert_eq!(count(&db, "akidb_task_events").await?, 1);
    assert_eq!(count(&db, "akidb_task_operations").await?, 1);
    Ok(())
}

#[test]
fn tasks_and_deliveries_survive_reopen() -> Result<()> {
    for policy in POLICIES {
        block_on(reopen_persistence(policy))?;
    }
    Ok(())
}

async fn reopen_persistence(policy: WritePolicy) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("reopen.db");
    {
        let db = Database::open(&path).await?.with_write_policy(policy);
        mvcc::install(&db).await?;
        mvcc::install(&db).await?;
        assert!(mvcc::create_task(&db, "ws", "task-1", "run-1", "queued").await?);
        let lease = mvcc::claim(&db, "ws", "task-1", "worker-a", 1_000, 5_000)
            .await?
            .expect("claim should succeed");
        let mut step = transition("op-1", "evt-1", 1, lease.revision, "running");
        step.checkpoint = Some("cp-1".to_owned());
        step.deliveries = vec![delivery("retrieval")];
        assert_eq!(
            mvcc::transition(&db, &lease, &step, 1_100).await?,
            TransitionOutcome::Committed { revision: 2 }
        );
    }

    let db = Database::open_existing(&path)
        .await?
        .with_write_policy(policy);
    let snapshot = task_snapshot(&db, "ws", "task-1").await?;
    assert_eq!(snapshot.0, "running");
    assert_eq!(snapshot.1, 2);
    assert_eq!(snapshot.2.as_deref(), Some("cp-1"));
    assert_eq!(snapshot.3, 1);

    let operation = mvcc::lookup_operation(&db, "ws", "op-1")
        .await?
        .expect("operation should persist");
    assert_eq!(operation.revision, 2);
    assert_eq!(operation.event_id, "evt-1");

    let pending = mvcc::pending_deliveries(&db, "ws", 10).await?;
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].operation_id, "op-1");
    assert_eq!(pending[0].destination, "retrieval");
    assert_eq!(pending[0].status, "pending");
    assert_eq!(pending[0].attempts, 0);
    Ok(())
}

#[test]
fn invalid_leases_limits_and_null_keys_are_rejected() -> Result<()> {
    for policy in POLICIES {
        block_on(validation(policy))?;
    }
    Ok(())
}

async fn validation(policy: WritePolicy) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = Database::open(dir.path().join("invalid.db"))
        .await?
        .with_write_policy(policy);
    mvcc::install(&db).await?;
    assert!(mvcc::create_task(&db, "ws", "task-1", "run-1", "queued").await?);
    for lease_ms in [0, -1] {
        assert!(
            mvcc::claim(&db, "ws", "task-1", "worker-a", 1_000, lease_ms)
                .await
                .is_err()
        );
    }
    let lease = mvcc::claim(&db, "ws", "task-1", "worker-a", 1_000, 5_000)
        .await?
        .expect("claim should succeed");
    assert!(mvcc::renew(&db, &lease, 1_100, 0).await.is_err());
    let mut start = transition("op-1", "evt-1", 1, lease.revision, "running");
    start.deliveries = vec![delivery("retrieval")];
    mvcc::transition(&db, &lease, &start, 1_200).await?;
    assert_eq!(mvcc::pending_deliveries(&db, "ws", 10).await?.len(), 1);
    for limit in [0, -1] {
        assert!(mvcc::pending_deliveries(&db, "ws", limit).await?.is_empty());
    }
    for sql in [
        "INSERT INTO akidb_tasks(workspace_id, task_id, run_id, state, revision)
         VALUES (NULL, 'task-2', 'run-2', 'queued', 1)",
        "INSERT INTO akidb_task_operations(workspace_id, operation_id, task_id, revision, event_id)
         VALUES ('ws', NULL, 'task-1', 1, 'evt-x')",
    ] {
        let result = db
            .with_immediate_transaction(async |tx| tx.execute(sql, ()).await)
            .await;
        assert!(result.is_err(), "{sql}");
    }
    Ok(())
}

#[test]
fn task_events_are_append_only() -> Result<()> {
    for policy in POLICIES {
        block_on(append_only_events(policy))?;
    }
    Ok(())
}

async fn append_only_events(policy: WritePolicy) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = Database::open(dir.path().join("append.db"))
        .await?
        .with_write_policy(policy);
    mvcc::install(&db).await?;
    assert!(mvcc::create_task(&db, "ws", "task-1", "run-1", "queued").await?);
    let lease = mvcc::claim(&db, "ws", "task-1", "worker-a", 1_000, 5_000)
        .await?
        .expect("claim should succeed");
    let started = transition("op-1", "evt-1", 1, lease.revision, "running");
    assert_eq!(
        mvcc::transition(&db, &lease, &started, 1_100).await?,
        TransitionOutcome::Committed { revision: 2 }
    );

    for sql in [
        "UPDATE akidb_task_events SET kind = 'changed' WHERE workspace_id = 'ws'",
        "DELETE FROM akidb_task_events WHERE workspace_id = 'ws'",
    ] {
        let result = db
            .with_immediate_transaction(async |tx| tx.execute(sql, ()).await)
            .await;
        assert!(result.is_err(), "{sql}");
    }
    let event = db
        .with_transaction(async |tx| {
            let row = tx
                .prepare(
                    "SELECT kind, (SELECT COUNT(*) FROM akidb_task_events)
                       FROM akidb_task_events
                      WHERE workspace_id = 'ws' AND event_id = 'evt-1'",
                )
                .await?
                .query_row(())
                .await?;
            Ok::<_, turso::Error>((row.get::<String>(0)?, row.get::<i64>(1)?))
        })
        .await?;
    assert_eq!(event, ("state_changed".to_owned(), 1));
    Ok(())
}
