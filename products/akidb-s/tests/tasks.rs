use akidb_s::{
    backup, open, open_existing, restore,
    rusqlite::{self, Connection},
    tasks::{
        self, BlockedResolution, Delivery, DeliveryAck, DestinationCounts, DispatchReport, Lease,
        RecoveryFence, RecoveryManifest, SendOutcome, Transition, TransitionOutcome,
    },
};
use anyhow::Result;
use std::{
    cell::RefCell,
    path::{Path, PathBuf},
    rc::Rc,
    sync::Barrier,
    thread,
    time::Duration,
};

fn setup() -> Result<(tempfile::TempDir, PathBuf, Connection)> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("tasks.db");
    let conn = open(&path)?;
    tasks::install(&conn)?;
    Ok((dir, path, conn))
}

fn control_path(dir: &tempfile::TempDir) -> PathBuf {
    dir.path().join("recovery-control.db")
}

fn open_control(dir: &tempfile::TempDir) -> Result<tasks::RecoveryControl> {
    Ok(tasks::RecoveryControl::open(control_path(dir))?)
}

// Simulate a crash after begin_recovery wrote the external control file but
// before it updated the task database.
fn advance_control_only(control_path: &Path, workspace_id: &str, now_ms: i64) -> Result<i64> {
    let mut conn = rusqlite::Connection::open(control_path)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    tx.execute(
        "INSERT INTO akidb_recovery_control
            (workspace_id, generation, active, updated_ms)
         VALUES (?1, 1, 1, ?2)
         ON CONFLICT(workspace_id) DO UPDATE
             SET generation = generation + 1,
                 active = 1,
                 updated_ms = excluded.updated_ms",
        rusqlite::params![workspace_id, now_ms],
    )?;
    let generation: i64 = tx.query_row(
        "SELECT generation
           FROM akidb_recovery_control
          WHERE workspace_id = ?1",
        rusqlite::params![workspace_id],
        |row| row.get(0),
    )?;
    tx.commit()?;
    Ok(generation)
}

// Overwrite the control row to simulate an overlapping begin_recovery whose
// control write happened at another generation.
fn set_control_generation(
    control_path: &Path,
    workspace_id: &str,
    generation: i64,
    now_ms: i64,
) -> Result<()> {
    let mut conn = rusqlite::Connection::open(control_path)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    tx.execute(
        "INSERT INTO akidb_recovery_control
            (workspace_id, generation, active, updated_ms)
         VALUES (?1, ?2, 1, ?3)
         ON CONFLICT(workspace_id) DO UPDATE
             SET generation = excluded.generation,
                 active = 1,
                 updated_ms = excluded.updated_ms",
        rusqlite::params![workspace_id, generation, now_ms],
    )?;
    tx.commit()?;
    Ok(())
}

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

fn count(conn: &Connection, table: &str) -> Result<i64> {
    let sql = match table {
        "akidb_tasks" => "SELECT COUNT(*) FROM akidb_tasks",
        "akidb_task_events" => "SELECT COUNT(*) FROM akidb_task_events",
        "akidb_task_operations" => "SELECT COUNT(*) FROM akidb_task_operations",
        "akidb_task_deliveries" => "SELECT COUNT(*) FROM akidb_task_deliveries",
        other => anyhow::bail!("unexpected table {other}"),
    };
    Ok(conn.query_row(sql, [], |row| row.get(0))?)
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

fn task_snapshot(conn: &Connection, workspace_id: &str, task_id: &str) -> Result<TaskSnapshot> {
    Ok(conn.query_row(
        "SELECT state, revision, checkpoint, checkpoint_version,
                lease_owner, lease_version, lease_expires_ms
           FROM akidb_tasks
          WHERE workspace_id = ?1 AND task_id = ?2",
        rusqlite::params![workspace_id, task_id],
        |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
                row.get(6)?,
            ))
        },
    )?)
}

fn delivery_row(
    conn: &Connection,
    workspace_id: &str,
    operation_id: &str,
    destination: &str,
) -> Result<(String, i64, i64)> {
    Ok(conn.query_row(
        "SELECT status, attempts, updated_ms
           FROM akidb_task_deliveries
          WHERE workspace_id = ?1 AND operation_id = ?2 AND destination = ?3",
        rusqlite::params![workspace_id, operation_id, destination],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?)
}

#[test]
fn claim_race_has_exactly_one_winner() -> Result<()> {
    let (dir, path, conn) = setup()?;
    drop(conn);
    let control_path = control_path(&dir);

    for round in 0..20 {
        let task_id = format!("race-{round}");
        {
            let mut conn = open(&path)?;
            assert!(tasks::create_task(
                &mut conn, "ws", &task_id, "run-1", "ready"
            )?);
        }

        // A failed open in a worker would strand every other worker at the
        // barrier. Prepare all sessions before starting the claim race.
        let mut sessions = Vec::with_capacity(8);
        for _ in 0..8 {
            let conn = open_existing(&path)?;
            conn.busy_timeout(Duration::from_secs(10))?;
            sessions.push((conn, tasks::RecoveryControl::open(&control_path)?));
        }
        let start = Barrier::new(sessions.len());
        let results = thread::scope(|scope| -> Result<Vec<Option<Lease>>> {
            let handles: Vec<_> = sessions
                .into_iter()
                .enumerate()
                .map(|(worker, (mut conn, control))| {
                    let start = &start;
                    let task_id = &task_id;
                    scope.spawn(move || -> Result<Option<Lease>> {
                        start.wait();
                        let owner = format!("worker-{worker}");
                        Ok(tasks::claim(
                            &mut conn, &control, "ws", task_id, &owner, 1_000, 5_000,
                        )?)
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
        assert_eq!(winners, 1, "round {round}");
    }
    Ok(())
}

#[test]
fn takeover_fences_the_old_lease() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let control = open_control(&dir)?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    let lease_a = tasks::claim(&mut conn, &control, "ws", "task-1", "worker-a", 1_000, 100)?
        .expect("worker A should claim the task");
    assert_eq!(lease_a.lease_version, 1);
    assert_eq!(lease_a.expires_ms, 1_100);

    let lease_b = tasks::claim(
        &mut conn, &control, "ws", "task-1", "worker-b", 1_100, 1_000,
    )?
    .expect("worker B should take over the expired lease");
    assert_eq!(lease_b.lease_version, 2);
    assert_eq!(lease_b.owner, "worker-b");

    let before = task_snapshot(&conn, "ws", "task-1")?;
    let mut stale = transition("op-a", "evt-a", 1, lease_a.revision, "running");
    stale.checkpoint = Some("cp-a".to_owned());
    stale.deliveries = vec![delivery("retrieval")];
    let outcome = tasks::transition(&mut conn, &control, &lease_a, &stale, 1_150)?;
    assert_eq!(
        outcome,
        TransitionOutcome::Stale {
            current_revision: 1,
            current_lease_version: 2,
        }
    );
    assert_eq!(task_snapshot(&conn, "ws", "task-1")?, before);
    assert_eq!(count(&conn, "akidb_tasks")?, 1);
    assert_eq!(count(&conn, "akidb_task_events")?, 0);
    assert_eq!(count(&conn, "akidb_task_operations")?, 0);
    assert_eq!(count(&conn, "akidb_task_deliveries")?, 0);
    Ok(())
}

#[test]
fn transition_rolls_back_on_duplicate_delivery_destination() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let control = open_control(&dir)?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    let lease = tasks::claim(
        &mut conn, &control, "ws", "task-1", "worker-a", 1_000, 5_000,
    )?
    .expect("claim should succeed");
    let before = task_snapshot(&conn, "ws", "task-1")?;

    let mut failing = transition("op-1", "evt-1", 1, lease.revision, "running");
    failing.checkpoint = Some("cp-1".to_owned());
    failing.deliveries = vec![delivery("retrieval"), delivery("retrieval")];
    let error = tasks::transition(&mut conn, &control, &lease, &failing, 1_100).unwrap_err();
    assert!(
        matches!(
            error,
            rusqlite::Error::SqliteFailure(code, _)
                if code.code == rusqlite::ErrorCode::ConstraintViolation
        ),
        "unexpected error: {error:?}"
    );

    assert_eq!(task_snapshot(&conn, "ws", "task-1")?, before);
    assert_eq!(count(&conn, "akidb_task_events")?, 0);
    assert_eq!(count(&conn, "akidb_task_operations")?, 0);
    assert_eq!(count(&conn, "akidb_task_deliveries")?, 0);
    assert!(tasks::lookup_operation(&conn, "ws", "op-1")?.is_none());
    Ok(())
}

#[test]
fn lost_acknowledgement_returns_the_committed_revision() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let control = open_control(&dir)?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    let lease = tasks::claim(
        &mut conn, &control, "ws", "task-1", "worker-a", 1_000, 5_000,
    )?
    .expect("claim should succeed");

    let mut first = transition("op-1", "evt-1", 1, lease.revision, "done");
    first.deliveries = vec![delivery("retrieval"), delivery("memory")];
    let outcome = tasks::transition(&mut conn, &control, &lease, &first, 1_100)?;
    assert_eq!(outcome, TransitionOutcome::Committed { revision: 2 });

    // A retry after a lost acknowledgement resends the same transition,
    // with its deliveries in any order.
    let mut retry = first.clone();
    retry.deliveries.reverse();
    let outcome = tasks::transition(&mut conn, &control, &lease, &retry, 1_200)?;
    assert_eq!(outcome, TransitionOutcome::AlreadyCommitted { revision: 2 });

    // Reusing the key for a different effect is a conflict, not a retry.
    let mut different = transition("op-1", "evt-2", 2, 2, "other");
    different.deliveries = vec![delivery("analytics")];
    let mut changed_payload = first.clone();
    changed_payload.deliveries[0].payload = "{}".to_owned();
    for conflict in [different, changed_payload] {
        assert_eq!(
            tasks::transition(&mut conn, &control, &lease, &conflict, 1_300)?,
            TransitionOutcome::ConflictingOperation {
                task_id: "task-1".to_owned()
            }
        );
    }

    assert_eq!(count(&conn, "akidb_task_events")?, 1);
    assert_eq!(count(&conn, "akidb_task_operations")?, 1);
    assert_eq!(count(&conn, "akidb_task_deliveries")?, 2);
    let snapshot = task_snapshot(&conn, "ws", "task-1")?;
    assert_eq!(snapshot.0, "done");
    assert_eq!(snapshot.1, 2);
    let operation =
        tasks::lookup_operation(&conn, "ws", "op-1")?.expect("operation should be recorded");
    assert_eq!(operation.workspace_id, "ws");
    assert_eq!(operation.operation_id, "op-1");
    assert_eq!(operation.task_id, "task-1");
    assert_eq!(operation.revision, 2);
    assert_eq!(operation.event_id, "evt-1");
    Ok(())
}

#[test]
fn an_operation_id_reused_for_another_task_conflicts() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let control = open_control(&dir)?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    assert!(tasks::create_task(
        &mut conn, "ws", "task-2", "run-2", "queued"
    )?);
    let first = tasks::claim(
        &mut conn, &control, "ws", "task-1", "worker-a", 1_000, 5_000,
    )?
    .expect("claim should succeed");
    let second = tasks::claim(
        &mut conn, &control, "ws", "task-2", "worker-b", 1_000, 5_000,
    )?
    .expect("claim should succeed");
    let outcome = tasks::transition(
        &mut conn,
        &control,
        &first,
        &transition("op-1", "evt-1", 1, first.revision, "done"),
        1_100,
    )?;
    assert_eq!(outcome, TransitionOutcome::Committed { revision: 2 });

    let before = task_snapshot(&conn, "ws", "task-2")?;
    let outcome = tasks::transition(
        &mut conn,
        &control,
        &second,
        &transition("op-1", "evt-2", 1, second.revision, "done"),
        1_200,
    )?;
    assert_eq!(
        outcome,
        TransitionOutcome::ConflictingOperation {
            task_id: "task-1".to_owned()
        }
    );
    assert_eq!(task_snapshot(&conn, "ws", "task-2")?, before);
    assert_eq!(count(&conn, "akidb_task_events")?, 1);
    assert_eq!(count(&conn, "akidb_task_operations")?, 1);
    Ok(())
}

#[test]
fn delivery_acknowledgements_are_idempotent_and_respect_blocked() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let control = open_control(&dir)?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    let lease = tasks::claim(
        &mut conn, &control, "ws", "task-1", "worker-a", 1_000, 5_000,
    )?
    .expect("claim should succeed");
    let mut start = transition("op-1", "evt-1", 1, lease.revision, "done");
    start.deliveries = vec![delivery("retrieval"), delivery("memory")];
    assert_eq!(
        tasks::transition(&mut conn, &control, &lease, &start, 1_100)?,
        TransitionOutcome::Committed { revision: 2 }
    );

    assert_eq!(
        tasks::mark_delivered(&mut conn, "ws", "op-1", "retrieval", 2_000)?,
        DeliveryAck::Delivered
    );
    let after_first = delivery_row(&conn, "ws", "op-1", "retrieval")?;
    assert_eq!(after_first, ("delivered".to_owned(), 0, 2_000));

    assert_eq!(
        tasks::mark_delivered(&mut conn, "ws", "op-1", "retrieval", 3_000)?,
        DeliveryAck::AlreadyDelivered
    );
    assert_eq!(delivery_row(&conn, "ws", "op-1", "retrieval")?, after_first);
    assert!(!tasks::block_delivery(
        &mut conn,
        "ws",
        "op-1",
        "retrieval",
        3_500
    )?);
    assert_eq!(delivery_row(&conn, "ws", "op-1", "retrieval")?, after_first);

    assert!(tasks::record_attempt(
        &mut conn, "ws", "op-1", "memory", 1_500
    )?);
    assert_eq!(
        delivery_row(&conn, "ws", "op-1", "memory")?,
        ("pending".to_owned(), 1, 1_500)
    );
    assert!(tasks::block_delivery(
        &mut conn, "ws", "op-1", "memory", 4_000
    )?);
    let blocked = delivery_row(&conn, "ws", "op-1", "memory")?;
    assert_eq!(blocked, ("blocked".to_owned(), 1, 4_000));
    assert_eq!(
        tasks::mark_delivered(&mut conn, "ws", "op-1", "memory", 5_000)?,
        DeliveryAck::Blocked
    );
    assert_eq!(delivery_row(&conn, "ws", "op-1", "memory")?, blocked);
    // A late attempt changes neither a delivered nor a blocked row.
    assert!(!tasks::record_attempt(
        &mut conn,
        "ws",
        "op-1",
        "retrieval",
        7_000
    )?);
    assert!(!tasks::record_attempt(
        &mut conn, "ws", "op-1", "memory", 7_000
    )?);
    assert!(!tasks::record_attempt(
        &mut conn, "ws", "op-1", "missing", 7_000
    )?);
    assert_eq!(delivery_row(&conn, "ws", "op-1", "retrieval")?, after_first);
    assert_eq!(delivery_row(&conn, "ws", "op-1", "memory")?, blocked);
    assert_eq!(
        tasks::mark_delivered(&mut conn, "ws", "op-1", "missing", 6_000)?,
        DeliveryAck::Unknown
    );

    // Recovery resolves a blocked row once its destination has answered.
    for (destination, resolution) in [
        ("retrieval", BlockedResolution::Delivered),
        ("retrieval", BlockedResolution::Retry),
        ("missing", BlockedResolution::Delivered),
    ] {
        assert!(!tasks::resolve_blocked_delivery(
            &mut conn,
            "ws",
            "op-1",
            destination,
            resolution,
            8_000
        )?);
    }
    assert_eq!(delivery_row(&conn, "ws", "op-1", "retrieval")?, after_first);
    assert!(tasks::resolve_blocked_delivery(
        &mut conn,
        "ws",
        "op-1",
        "memory",
        BlockedResolution::Retry,
        8_000
    )?);
    assert_eq!(
        delivery_row(&conn, "ws", "op-1", "memory")?,
        ("pending".to_owned(), 1, 8_000)
    );
    assert!(tasks::block_delivery(
        &mut conn, "ws", "op-1", "memory", 9_000
    )?);
    assert!(tasks::resolve_blocked_delivery(
        &mut conn,
        "ws",
        "op-1",
        "memory",
        BlockedResolution::Delivered,
        9_500
    )?);
    assert_eq!(
        delivery_row(&conn, "ws", "op-1", "memory")?,
        ("delivered".to_owned(), 1, 9_500)
    );
    assert!(!tasks::resolve_blocked_delivery(
        &mut conn,
        "ws",
        "op-1",
        "memory",
        BlockedResolution::Delivered,
        9_600
    )?);
    Ok(())
}

#[test]
fn workspaces_are_isolated() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let control = open_control(&dir)?;
    assert!(tasks::create_task(
        &mut conn, "ws-a", "shared", "run-a", "queued-a"
    )?);
    assert!(tasks::create_task(
        &mut conn, "ws-b", "shared", "run-b", "queued-b"
    )?);

    let lease_a = tasks::claim(
        &mut conn, &control, "ws-a", "shared", "worker-a", 1_000, 5_000,
    )?
    .expect("workspace A claim should succeed");
    let lease_b = tasks::claim(
        &mut conn, &control, "ws-b", "shared", "worker-b", 1_000, 5_000,
    )?
    .expect("workspace B claim should succeed");
    assert_eq!(lease_a.run_id, "run-a");
    assert_eq!(lease_b.run_id, "run-b");

    let mut first_a = transition("op-1", "evt-a", 1, lease_a.revision, "done-a");
    first_a.deliveries = vec![delivery("dest-a")];
    assert_eq!(
        tasks::transition(&mut conn, &control, &lease_a, &first_a, 1_100)?,
        TransitionOutcome::Committed { revision: 2 }
    );
    assert!(tasks::lookup_operation(&conn, "ws-a", "op-1")?.is_some());
    assert!(tasks::lookup_operation(&conn, "ws-b", "op-1")?.is_none());
    assert_eq!(task_snapshot(&conn, "ws-b", "shared")?.0, "queued-b");
    assert_eq!(task_snapshot(&conn, "ws-b", "shared")?.1, 1);

    let mut first_b = transition("op-1", "evt-b", 1, lease_b.revision, "done-b");
    first_b.deliveries = vec![delivery("dest-b")];
    assert_eq!(
        tasks::transition(&mut conn, &control, &lease_b, &first_b, 1_200)?,
        TransitionOutcome::Committed { revision: 2 }
    );
    assert_eq!(task_snapshot(&conn, "ws-a", "shared")?.0, "done-a");
    assert_eq!(task_snapshot(&conn, "ws-b", "shared")?.0, "done-b");

    let operation_a = tasks::lookup_operation(&conn, "ws-a", "op-1")?
        .expect("workspace A operation should exist");
    assert_eq!(operation_a.event_id, "evt-a");
    let operation_b = tasks::lookup_operation(&conn, "ws-b", "op-1")?
        .expect("workspace B operation should exist");
    assert_eq!(operation_b.event_id, "evt-b");

    let pending_a = tasks::pending_deliveries(&conn, "ws-a", 10)?;
    assert_eq!(pending_a.len(), 1);
    assert_eq!(pending_a[0].destination, "dest-a");
    assert_eq!(pending_a[0].workspace_id, "ws-a");
    let pending_b = tasks::pending_deliveries(&conn, "ws-b", 10)?;
    assert_eq!(pending_b.len(), 1);
    assert_eq!(pending_b[0].destination, "dest-b");
    assert_eq!(pending_b[0].workspace_id, "ws-b");
    Ok(())
}

#[test]
fn stale_revision_is_rejected() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let control = open_control(&dir)?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    let lease = tasks::claim(
        &mut conn, &control, "ws", "task-1", "worker-a", 1_000, 5_000,
    )?
    .expect("claim should succeed");

    let behind = transition("op-0", "evt-0", 1, 0, "running");
    assert_eq!(
        tasks::transition(&mut conn, &control, &lease, &behind, 1_100)?,
        TransitionOutcome::Stale {
            current_revision: 1,
            current_lease_version: 1,
        }
    );
    assert_eq!(count(&conn, "akidb_task_events")?, 0);

    let current = transition("op-1", "evt-1", 1, lease.revision, "running");
    assert_eq!(
        tasks::transition(&mut conn, &control, &lease, &current, 1_200)?,
        TransitionOutcome::Committed { revision: 2 }
    );

    let one_behind = transition("op-2", "evt-2", 2, 1, "done");
    assert_eq!(
        tasks::transition(&mut conn, &control, &lease, &one_behind, 1_300)?,
        TransitionOutcome::Stale {
            current_revision: 2,
            current_lease_version: 1,
        }
    );
    assert_eq!(count(&conn, "akidb_task_events")?, 1);
    assert_eq!(count(&conn, "akidb_task_operations")?, 1);
    Ok(())
}

#[test]
fn task_events_are_append_only() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let control = open_control(&dir)?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    let lease = tasks::claim(
        &mut conn, &control, "ws", "task-1", "worker-a", 1_000, 5_000,
    )?
    .expect("claim should succeed");
    let started = transition("op-1", "evt-1", 1, lease.revision, "running");
    assert_eq!(
        tasks::transition(&mut conn, &control, &lease, &started, 1_100)?,
        TransitionOutcome::Committed { revision: 2 }
    );

    let update = conn.execute(
        "UPDATE akidb_task_events SET kind = 'changed' WHERE workspace_id = 'ws'",
        [],
    );
    assert!(update.is_err(), "UPDATE should be rejected");
    let delete = conn.execute(
        "DELETE FROM akidb_task_events WHERE workspace_id = 'ws'",
        [],
    );
    assert!(delete.is_err(), "DELETE should be rejected");

    let (kind, events) = conn.query_row(
        "SELECT kind, (SELECT COUNT(*) FROM akidb_task_events)
           FROM akidb_task_events
          WHERE workspace_id = 'ws' AND event_id = 'evt-1'",
        [],
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
    )?;
    assert_eq!(kind, "state_changed");
    assert_eq!(events, 1);
    Ok(())
}

#[test]
fn tasks_and_deliveries_survive_reopen() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("tasks.db");
    let control = open_control(&dir)?;
    {
        let mut conn = open(&path)?;
        tasks::install(&conn)?;
        tasks::install(&conn)?;
        assert!(tasks::create_task(
            &mut conn, "ws", "task-1", "run-1", "queued",
        )?);
        let lease = tasks::claim(
            &mut conn, &control, "ws", "task-1", "worker-a", 1_000, 5_000,
        )?
        .expect("claim should succeed");
        let mut step = transition("op-1", "evt-1", 1, lease.revision, "running");
        step.checkpoint = Some("cp-1".to_owned());
        step.deliveries = vec![delivery("retrieval")];
        assert_eq!(
            tasks::transition(&mut conn, &control, &lease, &step, 1_100)?,
            TransitionOutcome::Committed { revision: 2 }
        );
    }

    let conn = open_existing(&path)?;
    let snapshot = task_snapshot(&conn, "ws", "task-1")?;
    assert_eq!(snapshot.0, "running");
    assert_eq!(snapshot.1, 2);
    assert_eq!(snapshot.2.as_deref(), Some("cp-1"));
    assert_eq!(snapshot.3, 1);

    let operation =
        tasks::lookup_operation(&conn, "ws", "op-1")?.expect("operation should persist");
    assert_eq!(operation.revision, 2);
    assert_eq!(operation.event_id, "evt-1");

    let pending = tasks::pending_deliveries(&conn, "ws", 10)?;
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].operation_id, "op-1");
    assert_eq!(pending[0].destination, "retrieval");
    assert_eq!(pending[0].status, "pending");
    assert_eq!(pending[0].attempts, 0);
    Ok(())
}

#[test]
fn invalid_leases_limits_and_null_keys_are_rejected() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let control = open_control(&dir)?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    for lease_ms in [0, -1] {
        assert!(
            tasks::claim(&mut conn, &control, "ws", "task-1", "worker-a", 1_000, lease_ms).is_err()
        );
    }
    let lease = tasks::claim(
        &mut conn, &control, "ws", "task-1", "worker-a", 1_000, 5_000,
    )?
    .expect("claim should succeed");
    assert!(tasks::renew(&mut conn, &control, &lease, 1_100, 0).is_err());
    let mut start = transition("op-1", "evt-1", 1, lease.revision, "running");
    start.deliveries = vec![delivery("retrieval")];
    tasks::transition(&mut conn, &control, &lease, &start, 1_200)?;
    assert_eq!(tasks::pending_deliveries(&conn, "ws", 10)?.len(), 1);
    for limit in [0, -1] {
        assert!(tasks::pending_deliveries(&conn, "ws", limit)?.is_empty());
    }
    for sql in [
        "INSERT INTO akidb_tasks(workspace_id, task_id, run_id, state, revision)
         VALUES (NULL, 'task-2', 'run-2', 'queued', 1)",
        "INSERT INTO akidb_task_operations(workspace_id, operation_id, task_id, revision, event_id)
         VALUES ('ws', NULL, 'task-1', 1, 'evt-x')",
    ] {
        assert!(conn.execute(sql, []).is_err());
    }
    Ok(())
}

#[test]
fn a_lease_for_another_run_is_stale() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let control = open_control(&dir)?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    let lease = tasks::claim(
        &mut conn, &control, "ws", "task-1", "worker-a", 1_000, 5_000,
    )?
    .expect("claim should succeed");
    let mut other_run = lease.clone();
    other_run.run_id = "run-2".to_owned();
    let before = task_snapshot(&conn, "ws", "task-1")?;
    assert!(matches!(
        tasks::transition(
            &mut conn,
            &control,
            &other_run,
            &transition("op-1", "evt-1", 1, lease.revision, "done"),
            1_100
        )?,
        TransitionOutcome::Stale { .. }
    ));
    assert!(tasks::renew(&mut conn, &control, &other_run, 1_100, 5_000)?.is_none());
    assert_eq!(task_snapshot(&conn, "ws", "task-1")?, before);
    assert_eq!(count(&conn, "akidb_task_events")?, 0);
    Ok(())
}

fn setup_pending(
    conn: &mut Connection,
    control: &tasks::RecoveryControl,
    workspace_id: &str,
    task_id: &str,
    operation_id: &str,
    now_ms: i64,
    destinations: &[&str],
) -> Result<Lease> {
    let run_id = format!("{task_id}-run");
    assert!(tasks::create_task(
        conn,
        workspace_id,
        task_id,
        &run_id,
        "queued"
    )?);
    let lease = tasks::claim(
        conn,
        control,
        workspace_id,
        task_id,
        "worker-a",
        1_000,
        60_000,
    )?
    .expect("claim should succeed");
    let event_id = format!("{operation_id}-event");
    let mut change = transition(operation_id, &event_id, 1, lease.revision, "running");
    change.deliveries = destinations.iter().map(|name| delivery(name)).collect();
    assert_eq!(
        tasks::transition(conn, control, &lease, &change, now_ms)?,
        TransitionOutcome::Committed {
            revision: lease.revision + 1
        }
    );
    Ok(lease)
}

#[test]
fn dispatch_delivers_retries_and_blocks_in_order() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let control = open_control(&dir)?;
    setup_pending(
        &mut conn,
        &control,
        "ws",
        "task-1",
        "op-1",
        2_000,
        &["a", "b", "c", "d"],
    )?;

    let seen = Rc::new(RefCell::new(Vec::new()));
    let seen_in = Rc::clone(&seen);
    let report = tasks::dispatch(&mut conn, &control, "ws", 3_000, 10, move |pending| {
        seen_in.borrow_mut().push(pending.destination.clone());
        match pending.destination.as_str() {
            "a" | "d" => SendOutcome::Delivered,
            "b" => SendOutcome::Retry,
            "c" => SendOutcome::Uncertain,
            other => panic!("unexpected destination {other}"),
        }
    })?;
    assert_eq!(seen.borrow().join(""), "abcd");
    assert_eq!(
        report,
        DispatchReport {
            delivered: 2,
            retried: 1,
            blocked: 1,
            paused: false,
            stale_generation: false,
        }
    );
    assert_eq!(
        delivery_row(&conn, "ws", "op-1", "a")?,
        ("delivered".to_owned(), 1, 3_000)
    );
    assert_eq!(
        delivery_row(&conn, "ws", "op-1", "b")?,
        ("pending".to_owned(), 1, 3_000)
    );
    assert_eq!(
        delivery_row(&conn, "ws", "op-1", "c")?,
        ("blocked".to_owned(), 1, 3_000)
    );
    assert_eq!(
        delivery_row(&conn, "ws", "op-1", "d")?,
        ("delivered".to_owned(), 1, 3_000)
    );

    // A second pass sends only the delivery that was left pending.
    let mut second_calls = 0;
    let report = tasks::dispatch(&mut conn, &control, "ws", 4_000, 10, |pending| {
        second_calls += 1;
        assert_eq!(pending.destination, "b");
        SendOutcome::Retry
    })?;
    assert_eq!(second_calls, 1);
    assert_eq!(
        report,
        DispatchReport {
            delivered: 0,
            retried: 1,
            blocked: 0,
            paused: false,
            stale_generation: false,
        }
    );
    assert_eq!(
        delivery_row(&conn, "ws", "op-1", "a")?,
        ("delivered".to_owned(), 1, 3_000)
    );
    assert_eq!(
        delivery_row(&conn, "ws", "op-1", "b")?,
        ("pending".to_owned(), 2, 4_000)
    );
    assert_eq!(
        delivery_row(&conn, "ws", "op-1", "c")?,
        ("blocked".to_owned(), 1, 3_000)
    );
    assert_eq!(
        delivery_row(&conn, "ws", "op-1", "d")?,
        ("delivered".to_owned(), 1, 3_000)
    );
    Ok(())
}

#[test]
fn dispatch_while_paused_sends_nothing() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let control = open_control(&dir)?;
    setup_pending(
        &mut conn,
        &control,
        "ws",
        "task-1",
        "op-1",
        2_000,
        &["a", "b"],
    )?;
    tasks::pause_deliveries(&mut conn, "ws", 2_500)?;

    let mut calls = 0;
    let report = tasks::dispatch(&mut conn, &control, "ws", 3_000, 10, |_| {
        calls += 1;
        SendOutcome::Delivered
    })?;
    assert_eq!(calls, 0);
    assert_eq!(
        report,
        DispatchReport {
            delivered: 0,
            retried: 0,
            blocked: 0,
            paused: true,
            stale_generation: false,
        }
    );
    assert_eq!(
        delivery_row(&conn, "ws", "op-1", "a")?,
        ("pending".to_owned(), 0, 2_000)
    );
    assert_eq!(
        delivery_row(&conn, "ws", "op-1", "b")?,
        ("pending".to_owned(), 0, 2_000)
    );

    tasks::resume_deliveries(&mut conn, "ws", 4_000)?;
    let report = tasks::dispatch(&mut conn, &control, "ws", 4_500, 10, |_| {
        SendOutcome::Delivered
    })?;
    assert_eq!(
        report,
        DispatchReport {
            delivered: 2,
            retried: 0,
            blocked: 0,
            paused: false,
            stale_generation: false,
        }
    );
    Ok(())
}

#[test]
fn pause_from_another_connection_mid_batch_stops_dispatch() -> Result<()> {
    let (dir, path, mut conn) = setup()?;
    let control = open_control(&dir)?;
    setup_pending(
        &mut conn,
        &control,
        "ws",
        "task-1",
        "op-1",
        2_000,
        &["a", "b", "c"],
    )?;
    let mut other = open_existing(&path)?;
    let mut sends = Vec::new();
    let report = tasks::dispatch(&mut conn, &control, "ws", 3_000, 10, |pending| {
        sends.push(pending.destination.clone());
        if pending.destination == "a" {
            tasks::pause_deliveries(&mut other, "ws", 3_100).expect("pause should commit");
        }
        SendOutcome::Delivered
    })?;
    assert_eq!(sends, vec!["a".to_owned()]);
    assert_eq!(
        report,
        DispatchReport {
            delivered: 1,
            retried: 0,
            blocked: 0,
            paused: true,
            stale_generation: false,
        }
    );
    assert_eq!(
        delivery_row(&conn, "ws", "op-1", "a")?,
        ("delivered".to_owned(), 1, 3_000)
    );
    assert_eq!(
        delivery_row(&conn, "ws", "op-1", "b")?,
        ("pending".to_owned(), 0, 2_000)
    );
    assert_eq!(
        delivery_row(&conn, "ws", "op-1", "c")?,
        ("pending".to_owned(), 0, 2_000)
    );
    Ok(())
}

#[test]
fn a_delivery_blocked_during_its_send_counts_as_blocked() -> Result<()> {
    let (dir, path, mut conn) = setup()?;
    let control = open_control(&dir)?;
    setup_pending(
        &mut conn,
        &control,
        "ws",
        "task-1",
        "op-1",
        2_000,
        &["a", "b"],
    )?;
    let mut other = open_existing(&path)?;
    let report = tasks::dispatch(&mut conn, &control, "ws", 3_000, 10, |pending| {
        match pending.destination.as_str() {
            // An operator blocks "a" while its send runs; the send reports success.
            "a" => {
                assert!(tasks::block_delivery(&mut other, "ws", "op-1", "a", 3_050)
                    .expect("block should commit"));
                SendOutcome::Delivered
            }
            // Another dispatcher acknowledges "b" first; this one blocks it.
            _ => {
                assert_eq!(
                    tasks::mark_delivered(&mut other, "ws", "op-1", "b", 3_060)
                        .expect("ack should commit"),
                    DeliveryAck::Delivered
                );
                SendOutcome::Uncertain
            }
        }
    })?;
    assert_eq!(
        report,
        DispatchReport {
            delivered: 0,
            retried: 0,
            blocked: 1,
            paused: false,
            stale_generation: false,
        }
    );
    assert_eq!(delivery_row(&conn, "ws", "op-1", "a")?.0, "blocked");
    assert_eq!(delivery_row(&conn, "ws", "op-1", "b")?.0, "delivered");
    Ok(())
}

#[test]
fn callback_runs_without_an_open_transaction() -> Result<()> {
    let (dir, path, mut conn) = setup()?;
    let control = open_control(&dir)?;
    setup_pending(
        &mut conn,
        &control,
        "ws",
        "task-1",
        "op-1",
        2_000,
        &["a", "b"],
    )?;
    let mut other = open_existing(&path)?;
    other.busy_timeout(Duration::from_millis(0))?;
    let report = tasks::dispatch(&mut conn, &control, "ws", 3_000, 10, |_| {
        tasks::pause_deliveries(&mut other, "other-ws", 3_100)
            .expect("a write from another connection must not see SQLITE_BUSY");
        SendOutcome::Delivered
    })?;
    assert_eq!(
        report,
        DispatchReport {
            delivered: 2,
            retried: 0,
            blocked: 0,
            paused: false,
            stale_generation: false,
        }
    );
    assert!(tasks::recovery_manifest(&conn, &control, "other-ws")?.delivery_paused);
    Ok(())
}

#[test]
fn begin_recovery_fences_all_leases() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let mut control = open_control(&dir)?;
    let lease_one = setup_pending(&mut conn, &control, "ws", "task-1", "op-1", 2_000, &["a"])?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-2", "run-2", "queued"
    )?);
    let lease_two = tasks::claim(
        &mut conn, &control, "ws", "task-2", "worker-b", 1_000, 60_000,
    )?
    .expect("claim should succeed");
    setup_pending(
        &mut conn,
        &control,
        "other",
        "task-1",
        "op-1",
        2_000,
        &["a"],
    )?;

    let fence = tasks::begin_recovery(&mut conn, &mut control, "ws", 3_000)?;
    assert_eq!(
        fence,
        RecoveryFence {
            workspace_id: "ws".to_owned(),
            generation: 1,
            fenced_tasks: 2,
        }
    );

    let fenced_one = task_snapshot(&conn, "ws", "task-1")?;
    assert_eq!(fenced_one.0, "running");
    assert_eq!(fenced_one.1, 2);
    assert_eq!(fenced_one.4, None);
    assert_eq!(fenced_one.5, 2);
    assert_eq!(fenced_one.6, None);
    let fenced_two = task_snapshot(&conn, "ws", "task-2")?;
    assert_eq!(fenced_two.4, None);
    assert_eq!(fenced_two.5, 2);
    assert_eq!(fenced_two.6, None);
    let other = task_snapshot(&conn, "other", "task-1")?;
    assert_eq!(other.4.as_deref(), Some("worker-a"));
    assert_eq!(other.5, 1);

    let active_manifest = tasks::recovery_manifest(&conn, &control, "ws")?;
    assert!(active_manifest.delivery_paused);
    assert_eq!(active_manifest.external_generation, 1);
    assert!(active_manifest.external_active);
    let report = tasks::dispatch(&mut conn, &control, "ws", 3_100, 10, |_| {
        SendOutcome::Delivered
    })?;
    assert!(report.paused);
    assert!(!report.stale_generation);
    assert_eq!(report.delivered, 0);

    let old = transition("op-2", "evt-2", 2, lease_one.revision + 1, "done");
    assert_eq!(
        tasks::transition(&mut conn, &control, &lease_one, &old, 3_200)?,
        TransitionOutcome::Stale {
            current_revision: 2,
            current_lease_version: 2,
        }
    );
    let stale_two = transition("op-3", "evt-3", 1, lease_two.revision, "done");
    assert!(matches!(
        tasks::transition(&mut conn, &control, &lease_two, &stale_two, 3_300)?,
        TransitionOutcome::Stale { .. }
    ));
    assert!(tasks::renew(&mut conn, &control, &lease_one, 3_400, 1_000)?.is_none());

    let reclaimed = tasks::claim(
        &mut conn, &control, "ws", "task-1", "worker-c", 3_500, 5_000,
    )?
    .expect("a fenced task should be claimable");
    assert_eq!(reclaimed.owner, "worker-c");
    assert_eq!(reclaimed.lease_version, 3);
    assert!(reclaimed.lease_version > lease_one.lease_version);

    let second = tasks::begin_recovery(&mut conn, &mut control, "ws", 3_600)?;
    assert_eq!(second.generation, 2);
    assert_eq!(second.fenced_tasks, 1);
    let refenced = task_snapshot(&conn, "ws", "task-1")?;
    assert_eq!(refenced.4, None);
    assert_eq!(refenced.5, 4);
    assert_eq!(task_snapshot(&conn, "ws", "task-2")?.5, 2);
    assert_eq!(
        task_snapshot(&conn, "other", "task-1")?.4.as_deref(),
        Some("worker-a")
    );
    let other_manifest = tasks::recovery_manifest(&conn, &control, "other")?;
    assert_eq!(other_manifest.recovery_generation, 0);
    assert_eq!(other_manifest.external_generation, 0);
    assert!(!other_manifest.external_active);
    assert!(!other_manifest.delivery_paused);
    Ok(())
}

#[test]
fn finish_recovery_requires_the_current_generation() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let mut control = open_control(&dir)?;
    setup_pending(&mut conn, &control, "ws", "task-1", "op-1", 2_000, &["a"])?;
    let fence = tasks::begin_recovery(&mut conn, &mut control, "ws", 3_000)?;
    assert_eq!(fence.generation, 1);

    assert!(!tasks::finish_recovery(
        &mut conn,
        &mut control,
        "ws",
        fence.generation + 1,
        3_100
    )?);
    assert!(tasks::recovery_manifest(&conn, &control, "ws")?.delivery_paused);

    assert!(tasks::finish_recovery(
        &mut conn,
        &mut control,
        "ws",
        fence.generation,
        3_200
    )?);
    let manifest = tasks::recovery_manifest(&conn, &control, "ws")?;
    assert!(!manifest.delivery_paused);
    assert_eq!(manifest.recovery_generation, 1);
    assert_eq!(manifest.external_generation, 1);
    assert!(!manifest.external_active);
    let report = tasks::dispatch(&mut conn, &control, "ws", 3_300, 10, |_| {
        SendOutcome::Delivered
    })?;
    assert_eq!(
        report,
        DispatchReport {
            delivered: 1,
            retried: 0,
            blocked: 0,
            paused: false,
            stale_generation: false,
        }
    );

    let newer = tasks::begin_recovery(&mut conn, &mut control, "ws", 4_000)?;
    assert_eq!(newer.generation, 2);
    assert!(!tasks::finish_recovery(
        &mut conn,
        &mut control,
        "ws",
        fence.generation,
        4_100
    )?);
    assert!(tasks::recovery_manifest(&conn, &control, "ws")?.delivery_paused);
    assert!(tasks::finish_recovery(
        &mut conn,
        &mut control,
        "ws",
        newer.generation,
        4_200
    )?);
    assert!(!tasks::recovery_manifest(&conn, &control, "ws")?.delivery_paused);
    assert!(!tasks::finish_recovery(
        &mut conn,
        &mut control,
        "missing",
        1,
        4_300
    )?);
    Ok(())
}

#[test]
fn recovery_and_operator_pauses_are_separate() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let mut control = open_control(&dir)?;
    setup_pending(&mut conn, &control, "ws", "task-1", "op-1", 2_000, &["a"])?;

    // An operator resume cannot end a recovery.
    let fence = tasks::begin_recovery(&mut conn, &mut control, "ws", 3_000)?;
    tasks::resume_deliveries(&mut conn, "ws", 3_050)?;
    let manifest = tasks::recovery_manifest(&conn, &control, "ws")?;
    assert!(manifest.delivery_paused && manifest.recovery_active && !manifest.operator_paused);
    assert!(manifest.external_active);
    let report = tasks::dispatch(&mut conn, &control, "ws", 3_060, 10, |_| -> SendOutcome {
        panic!("nothing is sent during recovery")
    })?;
    assert!(report.paused);

    // Finishing the recovery keeps an operator pause set during it.
    tasks::pause_deliveries(&mut conn, "ws", 3_100)?;
    assert!(tasks::finish_recovery(
        &mut conn,
        &mut control,
        "ws",
        fence.generation,
        3_200
    )?);
    let manifest = tasks::recovery_manifest(&conn, &control, "ws")?;
    assert!(manifest.delivery_paused && manifest.operator_paused && !manifest.recovery_active);
    assert!(!manifest.external_active);

    // A retried finish changes nothing and cannot clear the operator pause.
    assert!(!tasks::finish_recovery(
        &mut conn,
        &mut control,
        "ws",
        fence.generation,
        3_300
    )?);
    assert!(tasks::recovery_manifest(&conn, &control, "ws")?.operator_paused);
    tasks::resume_deliveries(&mut conn, "ws", 3_400)?;
    assert!(!tasks::recovery_manifest(&conn, &control, "ws")?.delivery_paused);
    assert!(!tasks::finish_recovery(
        &mut conn,
        &mut control,
        "other",
        0,
        3_500
    )?);
    Ok(())
}

#[test]
fn a_pause_committed_before_the_attempt_stops_the_send() -> Result<()> {
    let (dir, path, mut conn) = setup()?;
    let control = open_control(&dir)?;
    let mut other_control = open_control(&dir)?;
    setup_pending(
        &mut conn,
        &control,
        "ws",
        "task-1",
        "op-1",
        2_000,
        &["a", "b"],
    )?;
    let mut other = open_existing(&path)?;
    let mut sends = Vec::new();
    let report = tasks::dispatch(&mut conn, &control, "ws", 3_000, 10, |pending| {
        sends.push(pending.destination.clone());
        // Recovery begins after "a" is sent and before "b" is attempted.
        tasks::begin_recovery(&mut other, &mut other_control, "ws", 3_010)
            .expect("recovery should begin");
        SendOutcome::Delivered
    })?;
    assert_eq!(sends, vec!["a".to_owned()]);
    assert!(report.paused);
    assert!(!report.stale_generation);
    // "b" was neither sent nor counted as an attempt.
    assert_eq!(
        delivery_row(&conn, "ws", "op-1", "b")?,
        ("pending".to_owned(), 0, 2_000)
    );
    Ok(())
}

#[test]
fn restoring_an_older_database_pauses_until_a_new_recovery_generation() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let mut control = open_control(&dir)?;
    setup_pending(&mut conn, &control, "ws", "task-1", "op-1", 2_000, &["a"])?;

    let backup_path = dir.path().join("tasks-backup.db");
    backup(&conn, &backup_path)?;

    let fence = tasks::begin_recovery(&mut conn, &mut control, "ws", 3_000)?;
    assert_eq!(fence.generation, 1);
    assert!(tasks::finish_recovery(
        &mut conn,
        &mut control,
        "ws",
        fence.generation,
        3_100
    )?);

    drop(conn);
    let restored_path = dir.path().join("restored.db");
    restore(&backup_path, &restored_path)?;
    let mut restored = open_existing(&restored_path)?;

    let manifest = tasks::recovery_manifest(&restored, &control, "ws")?;
    assert_eq!(manifest.recovery_generation, 0);
    assert_eq!(manifest.external_generation, fence.generation);
    assert!(!manifest.external_active);
    assert!(manifest.delivery_paused);

    let mut sends = 0;
    let report = tasks::dispatch(&mut restored, &control, "ws", 3_200, 10, |_| {
        sends += 1;
        SendOutcome::Delivered
    })?;
    assert_eq!(sends, 0);
    assert!(report.paused);
    assert!(report.stale_generation);
    assert_eq!(report.delivered, 0);

    let next = tasks::begin_recovery(&mut restored, &mut control, "ws", 3_300)?;
    assert!(next.generation > fence.generation);
    assert_eq!(next.generation, 2);
    assert!(tasks::finish_recovery(
        &mut restored,
        &mut control,
        "ws",
        next.generation,
        3_400
    )?);

    let report = tasks::dispatch(&mut restored, &control, "ws", 3_500, 10, |pending| {
        sends += 1;
        assert_eq!(pending.destination, "a");
        SendOutcome::Delivered
    })?;
    assert_eq!(sends, 1);
    assert!(!report.paused);
    assert!(!report.stale_generation);
    assert_eq!(report.delivered, 1);
    Ok(())
}

#[test]
fn crash_between_begin_writes_keeps_dispatch_blocked() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let mut control = open_control(&dir)?;
    setup_pending(&mut conn, &control, "ws", "task-1", "op-1", 2_000, &["a"])?;

    let generation = advance_control_only(&control_path(&dir), "ws", 3_000)?;
    assert_eq!(generation, 1);

    let manifest = tasks::recovery_manifest(&conn, &control, "ws")?;
    assert_eq!(manifest.recovery_generation, 0);
    assert_eq!(manifest.external_generation, generation);
    assert!(manifest.external_active);
    assert!(manifest.delivery_paused);

    let mut sends = 0;
    let report = tasks::dispatch(&mut conn, &control, "ws", 3_050, 10, |_| {
        sends += 1;
        SendOutcome::Delivered
    })?;
    assert_eq!(sends, 0);
    assert!(report.paused);
    assert!(report.stale_generation);

    // Finishing the generation whose task-database write never happened fails
    // and changes nothing.
    assert!(!tasks::finish_recovery(
        &mut conn,
        &mut control,
        "ws",
        generation,
        3_100
    )?);
    assert!(tasks::recovery_manifest(&conn, &control, "ws")?.external_active);

    // A new begin_recovery completes both writes and advances again.
    let fence = tasks::begin_recovery(&mut conn, &mut control, "ws", 3_200)?;
    assert!(fence.generation > generation);
    assert!(!tasks::finish_recovery(
        &mut conn,
        &mut control,
        "ws",
        generation,
        3_300
    )?);
    assert!(tasks::finish_recovery(
        &mut conn,
        &mut control,
        "ws",
        fence.generation,
        3_400
    )?);

    let report = tasks::dispatch(&mut conn, &control, "ws", 3_500, 10, |_| {
        SendOutcome::Delivered
    })?;
    assert_eq!(report.delivered, 1);
    assert!(!report.paused);
    assert!(!report.stale_generation);
    Ok(())
}

#[test]
fn crash_between_finish_writes_is_retry_safe() -> Result<()> {
    let (dir, path, mut conn) = setup()?;
    let mut control = open_control(&dir)?;
    setup_pending(&mut conn, &control, "ws", "task-1", "op-1", 2_000, &["a"])?;

    let fence = tasks::begin_recovery(&mut conn, &mut control, "ws", 3_000)?;
    // Simulate a crash after the task database write cleared recovery_active
    // but before the external control write cleared active.
    conn.execute(
        "UPDATE akidb_task_control
            SET recovery_active = 0
          WHERE workspace_id = 'ws'",
        [],
    )?;

    let before_crash = tasks::recovery_manifest(&conn, &control, "ws")?;
    drop(conn);
    drop(control);
    let mut conn = open_existing(&path)?;
    let mut control = open_control(&dir)?;

    let manifest = tasks::recovery_manifest(&conn, &control, "ws")?;
    assert_eq!(manifest, before_crash);
    assert!(!manifest.recovery_active);
    assert!(manifest.external_active);
    assert_eq!(manifest.recovery_generation, fence.generation);
    assert_eq!(manifest.external_generation, fence.generation);
    assert!(manifest.delivery_paused);

    let report = tasks::dispatch(&mut conn, &control, "ws", 3_100, 10, |_| {
        SendOutcome::Delivered
    })?;
    assert!(report.paused);
    assert!(!report.stale_generation);
    assert_eq!(report.delivered, 0);

    assert!(tasks::finish_recovery(
        &mut conn,
        &mut control,
        "ws",
        fence.generation,
        3_200
    )?);
    assert!(!tasks::recovery_manifest(&conn, &control, "ws")?.delivery_paused);
    let report = tasks::dispatch(&mut conn, &control, "ws", 3_300, 10, |_| {
        SendOutcome::Delivered
    })?;
    assert_eq!(report.delivered, 1);
    assert!(!report.paused);
    assert!(!report.stale_generation);
    assert!(!tasks::finish_recovery(
        &mut conn,
        &mut control,
        "ws",
        fence.generation,
        3_400
    )?);
    Ok(())
}

#[test]
fn crash_after_each_recovery_step_keeps_delivery_paused_and_manifest_durable() -> Result<()> {
    // ADR-0006 order: 1 begin, 2 reconcile deliveries, 3 collect the
    // manifest, 4 verify it, 5 rebuild derived views, 6 finish. Steps 3 to 5
    // only read. Step 6 crashes between its two writes, so delivery is still
    // paused and the call can be repeated.
    for crash_step in 1..=6 {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("tasks.db");
        let mut conn = open(&path)?;
        tasks::install(&conn)?;
        let mut control = open_control(&dir)?;
        setup_pending(
            &mut conn,
            &control,
            "ws",
            "task-1",
            "op-1",
            2_000,
            &["b", "a"],
        )?;
        setup_pending(
            &mut conn,
            &control,
            "ws",
            "task-2",
            "op-2",
            2_100,
            &["c", "a"],
        )?;
        // An uncertain send blocked op-2 for destination a before recovery.
        assert!(tasks::block_delivery(&mut conn, "ws", "op-2", "a", 2_500)?);

        let fence = tasks::begin_recovery(&mut conn, &mut control, "ws", 3_000)?;
        assert_eq!(fence.generation, 1, "crash after step {crash_step}");
        let generation = fence.generation;

        if crash_step >= 2 {
            // Lookup found op-1 at a and nothing for op-2 at a.
            assert_eq!(
                tasks::mark_delivered(&mut conn, "ws", "op-1", "a", 3_100)?,
                DeliveryAck::Delivered
            );
            assert!(tasks::resolve_blocked_delivery(
                &mut conn,
                "ws",
                "op-2",
                "a",
                BlockedResolution::Retry,
                3_200
            )?);
        }
        if crash_step >= 3 {
            let collected = tasks::recovery_manifest(&conn, &control, "ws")?;
            assert_eq!(collected.external_generation, generation);
            assert_eq!(collected.recovery_generation, generation);
            assert_eq!(
                collected
                    .destinations
                    .iter()
                    .map(|counts| counts.destination.as_str())
                    .collect::<Vec<_>>(),
                vec!["a", "b", "c"]
            );
        }
        if crash_step >= 4 {
            let verified = tasks::recovery_manifest(&conn, &control, "ws")?;
            assert_eq!(verified.recovery_generation, verified.external_generation);
            assert!(verified.external_active);
            assert_eq!(verified.blocked_deliveries, 0);
        }
        if crash_step >= 5 {
            let rebuilt = tasks::recovery_manifest(&conn, &control, "ws")?;
            assert_eq!(rebuilt.pending_deliveries, 3);
            assert_eq!(rebuilt.blocked_deliveries, 0);
            assert_eq!(rebuilt.delivered_deliveries, 1);
        }
        if crash_step >= 6 {
            // The task database write clears recovery_active before the
            // external control write clears active.
            conn.execute(
                "UPDATE akidb_task_control
                    SET recovery_active = 0
                  WHERE workspace_id = 'ws'",
                [],
            )?;
        }

        let before_crash = tasks::recovery_manifest(&conn, &control, "ws")?;
        drop(conn);
        drop(control);

        let mut conn = open_existing(&path)?;
        let mut control = open_control(&dir)?;
        let after_reopen = tasks::recovery_manifest(&conn, &control, "ws")?;
        assert_eq!(after_reopen, before_crash, "crash after step {crash_step}");

        let mut sends = 0;
        let report = tasks::dispatch(&mut conn, &control, "ws", 4_000, 10, |_| {
            sends += 1;
            SendOutcome::Delivered
        })?;
        assert_eq!(sends, 0, "crash after step {crash_step}");
        assert!(report.paused, "crash after step {crash_step}");
        assert!(!report.stale_generation, "crash after step {crash_step}");
        assert_eq!(report.delivered, 0);
        assert_eq!(
            tasks::recovery_manifest(&conn, &control, "ws")?,
            before_crash,
            "a paused dispatch changes nothing after step {crash_step}"
        );

        match crash_step {
            1 => {
                let newer = tasks::begin_recovery(&mut conn, &mut control, "ws", 4_100)?;
                assert_eq!(newer.generation, generation + 1);
                assert!(!tasks::finish_recovery(
                    &mut conn,
                    &mut control,
                    "ws",
                    generation,
                    4_200
                )?);
                // A blocked delivery also withholds finish.
                assert!(!tasks::finish_recovery(
                    &mut conn,
                    &mut control,
                    "ws",
                    newer.generation,
                    4_250
                )?);
                assert!(tasks::recovery_manifest(&conn, &control, "ws")?.delivery_paused);
                assert!(tasks::resolve_blocked_delivery(
                    &mut conn,
                    "ws",
                    "op-2",
                    "a",
                    BlockedResolution::Retry,
                    4_260
                )?);
                assert!(tasks::finish_recovery(
                    &mut conn,
                    &mut control,
                    "ws",
                    newer.generation,
                    4_300
                )?);
            }
            2 => {
                assert_eq!(
                    tasks::mark_delivered(&mut conn, "ws", "op-1", "a", 4_100)?,
                    DeliveryAck::AlreadyDelivered
                );
                assert!(!tasks::resolve_blocked_delivery(
                    &mut conn,
                    "ws",
                    "op-2",
                    "a",
                    BlockedResolution::Retry,
                    4_200
                )?);
                assert_eq!(
                    tasks::recovery_manifest(&conn, &control, "ws")?,
                    before_crash
                );
                assert!(tasks::finish_recovery(
                    &mut conn,
                    &mut control,
                    "ws",
                    generation,
                    4_300
                )?);
            }
            3..=5 => {
                assert_eq!(
                    tasks::recovery_manifest(&conn, &control, "ws")?,
                    before_crash,
                    "repeating a read-only step is safe"
                );
                assert!(tasks::finish_recovery(
                    &mut conn,
                    &mut control,
                    "ws",
                    generation,
                    4_100
                )?);
            }
            6 => {
                assert!(tasks::finish_recovery(
                    &mut conn,
                    &mut control,
                    "ws",
                    generation,
                    4_100
                )?);
                let finished = tasks::recovery_manifest(&conn, &control, "ws")?;
                assert!(!finished.delivery_paused);
                assert!(!finished.external_active);
                assert!(!finished.recovery_active);
                assert!(!tasks::finish_recovery(
                    &mut conn,
                    &mut control,
                    "ws",
                    generation,
                    4_200
                )?);
            }
            _ => unreachable!(),
        }

        let finished = tasks::recovery_manifest(&conn, &control, "ws")?;
        assert!(!finished.delivery_paused);
        let report = tasks::dispatch(&mut conn, &control, "ws", 5_000, 10, |_| {
            SendOutcome::Delivered
        })?;
        assert!(!report.paused);
        assert_eq!(report.delivered, finished.pending_deliveries as u64);
    }
    Ok(())
}

#[test]
fn recovery_control_refuses_the_task_database_file() -> Result<()> {
    let (_dir, path, _conn) = setup()?;
    let error = tasks::RecoveryControl::open(&path)
        .err()
        .expect("the task database must be refused");
    assert!(error.to_string().contains("task database"));
    Ok(())
}

#[test]
fn recovery_manifest_counts_match_table_contents_per_workspace() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let mut control = open_control(&dir)?;
    assert_eq!(
        tasks::recovery_manifest(&conn, &control, "empty")?,
        RecoveryManifest {
            workspace_id: "empty".to_owned(),
            schema_version: 1,
            recovery_generation: 0,
            external_generation: 0,
            observed_epoch: 0,
            database_epoch: 0,
            external_active: false,
            delivery_paused: false,
            operator_paused: false,
            recovery_active: false,
            tasks: 0,
            max_revision: 0,
            events: 0,
            operations: 0,
            pending_deliveries: 0,
            blocked_deliveries: 0,
            delivered_deliveries: 0,
            destinations: Vec::new(),
        }
    );

    assert!(tasks::create_task(
        &mut conn, "ws-a", "task-1", "run-a", "queued"
    )?);
    let lease_a = tasks::claim(
        &mut conn, &control, "ws-a", "task-1", "worker-a", 1_000, 60_000,
    )?
    .expect("claim should succeed");
    let mut first = transition("op-1", "evt-1", 1, lease_a.revision, "running");
    first.deliveries = vec![delivery("a"), delivery("b")];
    assert_eq!(
        tasks::transition(&mut conn, &control, &lease_a, &first, 2_000)?,
        TransitionOutcome::Committed { revision: 2 }
    );
    let mut second = transition("op-2", "evt-2", 2, 2, "done");
    second.deliveries = vec![delivery("c")];
    assert_eq!(
        tasks::transition(&mut conn, &control, &lease_a, &second, 2_100)?,
        TransitionOutcome::Committed { revision: 3 }
    );
    assert_eq!(
        tasks::mark_delivered(&mut conn, "ws-a", "op-1", "a", 3_000)?,
        DeliveryAck::Delivered
    );
    assert!(tasks::block_delivery(
        &mut conn, "ws-a", "op-2", "c", 3_100
    )?);

    assert!(tasks::create_task(
        &mut conn, "ws-b", "task-1", "run-b", "queued"
    )?);
    let lease_b = tasks::claim(
        &mut conn, &control, "ws-b", "task-1", "worker-b", 1_000, 60_000,
    )?
    .expect("claim should succeed");
    let mut other = transition("op-b1", "evt-b1", 1, lease_b.revision, "done");
    other.deliveries = vec![delivery("x")];
    assert_eq!(
        tasks::transition(&mut conn, &control, &lease_b, &other, 2_000)?,
        TransitionOutcome::Committed { revision: 2 }
    );

    let fence = tasks::begin_recovery(&mut conn, &mut control, "ws-a", 4_000)?;
    assert_eq!(fence.generation, 1);

    let manifest_a = tasks::recovery_manifest(&conn, &control, "ws-a")?;
    assert_eq!(manifest_a.workspace_id, "ws-a");
    assert_eq!(manifest_a.schema_version, 1);
    assert_eq!(manifest_a.recovery_generation, 1);
    assert_eq!(manifest_a.external_generation, 1);
    assert!(manifest_a.external_active);
    assert!(manifest_a.delivery_paused);
    assert_eq!(manifest_a.tasks, 1);
    assert_eq!(manifest_a.max_revision, 3);
    assert_eq!(manifest_a.events, 2);
    assert_eq!(manifest_a.operations, 2);
    assert_eq!(manifest_a.pending_deliveries, 1);
    assert_eq!(manifest_a.blocked_deliveries, 1);
    assert_eq!(manifest_a.delivered_deliveries, 1);

    let manifest_b = tasks::recovery_manifest(&conn, &control, "ws-b")?;
    assert_eq!(manifest_b.workspace_id, "ws-b");
    assert_eq!(manifest_b.schema_version, 1);
    assert_eq!(manifest_b.recovery_generation, 0);
    assert_eq!(manifest_b.external_generation, 0);
    assert!(!manifest_b.external_active);
    assert!(!manifest_b.delivery_paused);
    assert_eq!(manifest_b.tasks, 1);
    assert_eq!(manifest_b.max_revision, 2);
    assert_eq!(manifest_b.events, 1);
    assert_eq!(manifest_b.operations, 1);
    assert_eq!(manifest_b.pending_deliveries, 1);
    assert_eq!(manifest_b.blocked_deliveries, 0);
    assert_eq!(manifest_b.delivered_deliveries, 0);

    let (pending_a, blocked_a, delivered_a, pending_b): (i64, i64, i64, i64) = conn.query_row(
        "SELECT
                 (SELECT COUNT(*) FROM akidb_task_deliveries
                   WHERE workspace_id = 'ws-a' AND status = 'pending'),
                 (SELECT COUNT(*) FROM akidb_task_deliveries
                   WHERE workspace_id = 'ws-a' AND status = 'blocked'),
                 (SELECT COUNT(*) FROM akidb_task_deliveries
                   WHERE workspace_id = 'ws-a' AND status = 'delivered'),
                 (SELECT COUNT(*) FROM akidb_task_deliveries
                   WHERE workspace_id = 'ws-b' AND status = 'pending')",
        [],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )?;
    assert_eq!(
        (
            manifest_a.pending_deliveries,
            manifest_a.blocked_deliveries,
            manifest_a.delivered_deliveries,
            manifest_b.pending_deliveries,
        ),
        (pending_a, blocked_a, delivered_a, pending_b)
    );
    assert_eq!(
        manifest_a.destinations,
        vec![
            DestinationCounts {
                destination: "a".to_owned(),
                pending: 0,
                blocked: 0,
                delivered: 1,
            },
            DestinationCounts {
                destination: "b".to_owned(),
                pending: 1,
                blocked: 0,
                delivered: 0,
            },
            DestinationCounts {
                destination: "c".to_owned(),
                pending: 0,
                blocked: 1,
                delivered: 0,
            },
        ]
    );
    assert_eq!(
        manifest_b.destinations,
        vec![DestinationCounts {
            destination: "x".to_owned(),
            pending: 1,
            blocked: 0,
            delivered: 0,
        }]
    );
    assert_eq!(count(&conn, "akidb_tasks")?, 2);
    assert_eq!(count(&conn, "akidb_task_events")?, 3);
    assert_eq!(count(&conn, "akidb_task_operations")?, 3);
    assert_eq!(count(&conn, "akidb_task_deliveries")?, 4);
    Ok(())
}

#[test]
fn restored_backup_fences_a_worker_that_held_a_lease() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let mut control = open_control(&dir)?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    assert!(tasks::create_task(
        &mut conn, "ws", "task-2", "run-2", "queued"
    )?);
    let lease_a = tasks::claim(
        &mut conn, &control, "ws", "task-1", "worker-a", 1_000, 60_000,
    )?
    .expect("worker A should claim the task");

    let backup_path = dir.path().join("tasks-backup.db");
    backup(&conn, &backup_path)?;

    let fence = tasks::begin_recovery(&mut conn, &mut control, "ws", 2_000)?;
    assert_eq!(fence.generation, 1);
    assert_eq!(fence.fenced_tasks, 1);
    let lease_b = tasks::claim(
        &mut conn, &control, "ws", "task-1", "worker-b", 2_100, 60_000,
    )?
    .expect("worker B should claim the fenced task");
    let mut change_b = transition("op-b", "evt-b", 1, lease_b.revision, "running");
    change_b.deliveries = vec![delivery("retrieval")];
    assert_eq!(
        tasks::transition(&mut conn, &control, &lease_b, &change_b, 2_200)?,
        TransitionOutcome::Committed { revision: 2 }
    );
    assert!(tasks::finish_recovery(
        &mut conn,
        &mut control,
        "ws",
        fence.generation,
        2_300
    )?);
    let report = tasks::dispatch(&mut conn, &control, "ws", 2_400, 10, |_| {
        SendOutcome::Delivered
    })?;
    assert_eq!(
        report,
        DispatchReport {
            delivered: 1,
            retried: 0,
            blocked: 0,
            paused: false,
            stale_generation: false,
        }
    );
    drop(conn);

    let restored_path = dir.path().join("restored.db");
    restore(&backup_path, &restored_path)?;
    let mut restored = open_existing(&restored_path)?;
    let before = task_snapshot(&restored, "ws", "task-1")?;

    let mut stale = transition("op-a", "evt-a", 1, lease_a.revision, "running");
    stale.checkpoint = Some("cp-a".to_owned());
    stale.deliveries = vec![delivery("retrieval")];
    assert_eq!(
        tasks::transition(&mut restored, &control, &lease_a, &stale, 3_000)?,
        TransitionOutcome::RecoveryPending
    );
    assert_eq!(task_snapshot(&restored, "ws", "task-1")?, before);
    assert!(tasks::lookup_operation(&restored, "ws", "op-a")?.is_none());
    assert!(tasks::pending_deliveries(&restored, "ws", 10)?.is_empty());
    assert_eq!(count(&restored, "akidb_task_events")?, 0);
    assert_eq!(count(&restored, "akidb_task_operations")?, 0);
    assert_eq!(count(&restored, "akidb_task_deliveries")?, 0);

    assert!(tasks::renew(&mut restored, &control, &lease_a, 3_100, 5_000)?.is_none());
    assert!(tasks::claim(
        &mut restored,
        &control,
        "ws",
        "task-2",
        "worker-c",
        3_200,
        5_000
    )?
    .is_none());
    assert_eq!(task_snapshot(&restored, "ws", "task-1")?, before);
    assert_eq!(
        task_snapshot(&restored, "ws", "task-2")?,
        ("queued".to_owned(), 1, None, 0, None, 0, None)
    );

    let next = tasks::begin_recovery(&mut restored, &mut control, "ws", 4_000)?;
    assert_eq!(next.generation, 2);
    assert!(tasks::finish_recovery(
        &mut restored,
        &mut control,
        "ws",
        next.generation,
        4_100
    )?);
    assert_eq!(
        tasks::transition(&mut restored, &control, &lease_a, &stale, 4_200)?,
        TransitionOutcome::Stale {
            current_revision: 1,
            current_lease_version: 2,
        }
    );
    let reclaimed = tasks::claim(
        &mut restored,
        &control,
        "ws",
        "task-1",
        "worker-c",
        4_300,
        5_000,
    )?
    .expect("a new claim should succeed after recovery");
    assert_eq!(reclaimed.owner, "worker-c");
    assert_eq!(reclaimed.lease_version, 3);
    Ok(())
}

#[test]
fn half_begun_recovery_blocks_a_valid_lease() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let control = open_control(&dir)?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    assert!(tasks::create_task(
        &mut conn, "ws", "task-2", "run-2", "queued"
    )?);
    let lease = tasks::claim(
        &mut conn, &control, "ws", "task-1", "worker-a", 1_000, 60_000,
    )?
    .expect("claim should succeed");
    let before = task_snapshot(&conn, "ws", "task-1")?;

    let generation = advance_control_only(&control_path(&dir), "ws", 2_000)?;
    assert_eq!(generation, 1);

    let mut change = transition("op-1", "evt-1", 1, lease.revision, "running");
    change.checkpoint = Some("cp-1".to_owned());
    change.deliveries = vec![delivery("retrieval")];
    assert_eq!(
        tasks::transition(&mut conn, &control, &lease, &change, 2_100)?,
        TransitionOutcome::RecoveryPending
    );
    assert_eq!(task_snapshot(&conn, "ws", "task-1")?, before);
    assert!(tasks::lookup_operation(&conn, "ws", "op-1")?.is_none());
    assert!(tasks::pending_deliveries(&conn, "ws", 10)?.is_empty());
    assert_eq!(count(&conn, "akidb_task_events")?, 0);
    assert_eq!(count(&conn, "akidb_task_operations")?, 0);
    assert_eq!(count(&conn, "akidb_task_deliveries")?, 0);
    assert!(tasks::renew(&mut conn, &control, &lease, 2_200, 5_000)?.is_none());
    assert!(tasks::claim(&mut conn, &control, "ws", "task-2", "worker-b", 2_300, 5_000)?.is_none());
    Ok(())
}

#[test]
fn overlapping_begin_recovery_does_not_store_an_older_generation() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let control_path = control_path(&dir);
    let mut control = open_control(&dir)?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    let lease_a = tasks::claim(
        &mut conn, &control, "ws", "task-1", "worker-a", 1_000, 60_000,
    )?
    .expect("claim should succeed");
    assert_eq!(lease_a.lease_version, 1);

    // Two overlapping begins allocated generations 1 and 2 in the control.
    assert_eq!(advance_control_only(&control_path, "ws", 2_000)?, 1);
    assert_eq!(advance_control_only(&control_path, "ws", 2_100)?, 2);

    // The higher generation reaches the task database first.
    set_control_generation(&control_path, "ws", 1, 2_150)?;
    let higher = tasks::begin_recovery(&mut conn, &mut control, "ws", 2_200)?;
    assert_eq!(higher.generation, 2);
    assert_eq!(higher.fenced_tasks, 1);
    let lease_b = tasks::claim(
        &mut conn, &control, "ws", "task-1", "worker-b", 2_300, 60_000,
    )?
    .expect("worker B should claim the fenced task");

    // The delayed lower begin arrives after the higher write. It must roll
    // back without fencing B or overwriting generation 2.
    set_control_generation(&control_path, "ws", 0, 2_350)?;
    let error = tasks::begin_recovery(&mut conn, &mut control, "ws", 2_400)
        .expect_err("the lower generation must be rejected");
    assert!(error.to_string().contains("newer recovery superseded"));
    assert_eq!(
        task_snapshot(&conn, "ws", "task-1")?,
        (
            "queued".to_owned(),
            1,
            None,
            0,
            Some("worker-b".to_owned()),
            lease_b.lease_version,
            Some(lease_b.expires_ms),
        )
    );
    let manifest = tasks::recovery_manifest(&conn, &control, "ws")?;
    assert_eq!(manifest.recovery_generation, 2);

    // The control file keeps the newest generation, so the higher recovery
    // can finish and unblock the workspace.
    assert_eq!(advance_control_only(&control_path, "ws", 2_450)?, 2);
    assert!(tasks::finish_recovery(
        &mut conn,
        &mut control,
        "ws",
        higher.generation,
        2_500
    )?);
    let manifest = tasks::recovery_manifest(&conn, &control, "ws")?;
    assert_eq!(manifest.recovery_generation, 2);
    assert_eq!(manifest.external_generation, 2);
    assert!(!manifest.delivery_paused);
    assert!(!manifest.recovery_active);

    let mut change = transition("op-b", "evt-b", 1, lease_b.revision, "done");
    change.deliveries = vec![delivery("retrieval")];
    assert_eq!(
        tasks::transition(&mut conn, &control, &lease_b, &change, 2_600)?,
        TransitionOutcome::Committed { revision: 2 }
    );
    Ok(())
}

#[test]
fn restoring_a_backup_that_lost_sent_state_is_detected_without_a_recovery() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let mut control = open_control(&dir)?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    let lease_a = tasks::claim(
        &mut conn, &control, "ws", "task-1", "worker-a", 1_000, 1_000,
    )?
    .expect("worker A should claim the task");
    let mut first = transition("op-1", "evt-1", 1, lease_a.revision, "running");
    first.deliveries = vec![delivery("retrieval")];
    assert_eq!(
        tasks::transition(&mut conn, &control, &lease_a, &first, 1_100)?,
        TransitionOutcome::Committed { revision: 2 }
    );

    let backup_path = dir.path().join("tasks-backup.db");
    backup(&conn, &backup_path)?;

    // A's lease expires, B takes over and commits another pending delivery.
    let lease_b = tasks::claim(
        &mut conn, &control, "ws", "task-1", "worker-b", 2_100, 60_000,
    )?
    .expect("worker B should claim the expired lease");
    let mut second = transition("op-2", "evt-2", 2, lease_b.revision, "done");
    second.deliveries = vec![delivery("analytics")];
    assert_eq!(
        tasks::transition(&mut conn, &control, &lease_b, &second, 2_200)?,
        TransitionOutcome::Committed { revision: 3 }
    );

    let mut sent = Vec::new();
    let report = tasks::dispatch(&mut conn, &control, "ws", 2_300, 10, |pending| {
        sent.push(pending.operation_id.clone());
        SendOutcome::Delivered
    })?;
    assert_eq!(sent, vec!["op-1".to_owned(), "op-2".to_owned()]);
    assert_eq!(report.delivered, 2);
    assert!(!report.paused);
    assert!(!report.stale_generation);

    let manifest = tasks::recovery_manifest(&conn, &control, "ws")?;
    assert_eq!(manifest.recovery_generation, 0);
    assert_eq!(manifest.external_generation, 0);
    assert_eq!(manifest.observed_epoch, manifest.database_epoch);
    assert!(manifest.observed_epoch > 0);
    drop(conn);

    let restored_path = dir.path().join("restored.db");
    restore(&backup_path, &restored_path)?;
    let mut restored = open_existing(&restored_path)?;
    let manifest = tasks::recovery_manifest(&restored, &control, "ws")?;
    assert_eq!(manifest.recovery_generation, 0);
    assert_eq!(manifest.external_generation, 0);
    assert!(manifest.database_epoch < manifest.observed_epoch);
    assert!(manifest.delivery_paused);

    let mut sends = 0;
    let report = tasks::dispatch(&mut restored, &control, "ws", 3_000, 10, |_| {
        sends += 1;
        SendOutcome::Delivered
    })?;
    assert_eq!(sends, 0);
    assert!(report.paused);
    assert!(report.stale_generation);
    assert_eq!(report.delivered, 0);

    let mut stale = transition("op-a", "evt-a", 1, lease_a.revision, "running");
    stale.deliveries = vec![delivery("retrieval")];
    assert_eq!(
        tasks::transition(&mut restored, &control, &lease_a, &stale, 3_100)?,
        TransitionOutcome::RecoveryPending
    );
    assert!(tasks::renew(&mut restored, &control, &lease_a, 3_200, 5_000)?.is_none());
    assert!(tasks::claim(
        &mut restored,
        &control,
        "ws",
        "task-1",
        "worker-c",
        3_300,
        5_000
    )?
    .is_none());

    let fence = tasks::begin_recovery(&mut restored, &mut control, "ws", 4_000)?;
    assert_eq!(fence.generation, 1);
    let manifest = tasks::recovery_manifest(&restored, &control, "ws")?;
    assert_eq!(manifest.database_epoch, manifest.observed_epoch);
    assert!(tasks::finish_recovery(
        &mut restored,
        &mut control,
        "ws",
        fence.generation,
        4_100
    )?);

    let mut resumed = Vec::new();
    let report = tasks::dispatch(&mut restored, &control, "ws", 4_200, 10, |pending| {
        resumed.push(pending.operation_id.clone());
        SendOutcome::Delivered
    })?;
    assert_eq!(resumed, vec!["op-1".to_owned()]);
    assert_eq!(report.delivered, 1);
    assert!(!report.paused);
    assert!(!report.stale_generation);

    assert_eq!(
        tasks::transition(&mut restored, &control, &lease_a, &stale, 4_300)?,
        TransitionOutcome::Stale {
            current_revision: 2,
            current_lease_version: 2,
        }
    );
    let reclaimed = tasks::claim(
        &mut restored,
        &control,
        "ws",
        "task-1",
        "worker-c",
        4_400,
        5_000,
    )?
    .expect("a new claim should succeed after recovery");
    assert_eq!(reclaimed.owner, "worker-c");
    assert_eq!(reclaimed.lease_version, 3);
    Ok(())
}

#[test]
fn restoring_a_backup_taken_after_the_last_dispatch_is_not_stale() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let control = open_control(&dir)?;
    setup_pending(&mut conn, &control, "ws", "task-1", "op-1", 2_000, &["a"])?;

    let report = tasks::dispatch(&mut conn, &control, "ws", 3_000, 10, |_| SendOutcome::Retry)?;
    assert_eq!(report.retried, 1);
    assert!(!report.paused);
    assert!(!report.stale_generation);
    let manifest = tasks::recovery_manifest(&conn, &control, "ws")?;
    assert_eq!(manifest.observed_epoch, manifest.database_epoch);
    assert!(manifest.database_epoch > 0);

    let backup_path = dir.path().join("tasks-backup.db");
    backup(&conn, &backup_path)?;
    drop(conn);

    let restored_path = dir.path().join("restored.db");
    restore(&backup_path, &restored_path)?;
    let mut restored = open_existing(&restored_path)?;
    let manifest = tasks::recovery_manifest(&restored, &control, "ws")?;
    assert_eq!(manifest.observed_epoch, manifest.database_epoch);
    assert!(!manifest.delivery_paused);

    let mut sends = 0;
    let report = tasks::dispatch(&mut restored, &control, "ws", 4_000, 10, |_| {
        sends += 1;
        SendOutcome::Delivered
    })?;
    assert_eq!(sends, 1);
    assert_eq!(report.delivered, 1);
    assert!(!report.paused);
    assert!(!report.stale_generation);
    Ok(())
}

#[test]
fn dispatch_without_sending_does_not_write_the_observed_epoch() -> Result<()> {
    let (dir, _path, mut conn) = setup()?;
    let control = open_control(&dir)?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    let lease = tasks::claim(
        &mut conn, &control, "ws", "task-1", "worker-a", 1_000, 60_000,
    )?
    .expect("claim should succeed");
    assert_eq!(
        tasks::transition(
            &mut conn,
            &control,
            &lease,
            &transition("op-1", "evt-1", 1, lease.revision, "running"),
            2_000
        )?,
        TransitionOutcome::Committed { revision: 2 }
    );
    let manifest = tasks::recovery_manifest(&conn, &control, "ws")?;
    assert_eq!(manifest.database_epoch, 2);
    assert_eq!(manifest.observed_epoch, 0);

    let mut calls = 0;
    let report = tasks::dispatch(&mut conn, &control, "ws", 3_000, 10, |_| {
        calls += 1;
        SendOutcome::Delivered
    })?;
    assert_eq!(calls, 0);
    assert_eq!(
        report,
        DispatchReport {
            delivered: 0,
            retried: 0,
            blocked: 0,
            paused: false,
            stale_generation: false,
        }
    );
    let manifest = tasks::recovery_manifest(&conn, &control, "ws")?;
    assert_eq!(manifest.database_epoch, 2);
    assert_eq!(manifest.observed_epoch, 0);
    let raw = rusqlite::Connection::open(control_path(&dir))?;
    let rows: i64 = raw.query_row("SELECT COUNT(*) FROM akidb_recovery_control", [], |row| {
        row.get(0)
    })?;
    assert_eq!(rows, 0);
    Ok(())
}

#[test]
fn install_refuses_the_recovery_control_file() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = control_path(&dir);
    {
        let _control = tasks::RecoveryControl::open(&path)?;
    }
    let conn = open(&path)?;
    let error = tasks::install(&conn).expect_err("the recovery control file must be refused");
    assert!(error.to_string().contains("recovery control"));
    Ok(())
}
