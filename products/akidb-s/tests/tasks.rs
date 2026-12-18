use akidb_s::{
    open, open_existing,
    rusqlite::{self, Connection},
    tasks::{self, Delivery, DeliveryAck, Lease, Transition, TransitionOutcome},
};
use anyhow::Result;
use std::{path::PathBuf, sync::Barrier, thread, time::Duration};

fn setup() -> Result<(tempfile::TempDir, PathBuf, Connection)> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("tasks.db");
    let conn = open(&path)?;
    tasks::install(&conn)?;
    Ok((dir, path, conn))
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
    let (_dir, path, conn) = setup()?;
    drop(conn);

    for round in 0..20 {
        let task_id = format!("race-{round}");
        {
            let mut conn = open(&path)?;
            assert!(tasks::create_task(
                &mut conn, "ws", &task_id, "run-1", "ready"
            )?);
        }

        let start = Barrier::new(8);
        let results = thread::scope(|scope| -> Result<Vec<Option<Lease>>> {
            let handles: Vec<_> = (0..8)
                .map(|worker| {
                    let path = &path;
                    let start = &start;
                    let task_id = &task_id;
                    scope.spawn(move || -> Result<Option<Lease>> {
                        let mut conn = open_existing(path)?;
                        conn.busy_timeout(Duration::from_secs(10))?;
                        start.wait();
                        let owner = format!("worker-{worker}");
                        Ok(tasks::claim(
                            &mut conn, "ws", task_id, &owner, 1_000, 5_000,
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
    let (_dir, _path, mut conn) = setup()?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    let lease_a = tasks::claim(&mut conn, "ws", "task-1", "worker-a", 1_000, 100)?
        .expect("worker A should claim the task");
    assert_eq!(lease_a.lease_version, 1);
    assert_eq!(lease_a.expires_ms, 1_100);

    let lease_b = tasks::claim(&mut conn, "ws", "task-1", "worker-b", 1_100, 1_000)?
        .expect("worker B should take over the expired lease");
    assert_eq!(lease_b.lease_version, 2);
    assert_eq!(lease_b.owner, "worker-b");

    let before = task_snapshot(&conn, "ws", "task-1")?;
    let mut stale = transition("op-a", "evt-a", 1, lease_a.revision, "running");
    stale.checkpoint = Some("cp-a".to_owned());
    stale.deliveries = vec![delivery("retrieval")];
    let outcome = tasks::transition(&mut conn, &lease_a, &stale, 1_150)?;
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
    let (_dir, _path, mut conn) = setup()?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    let lease = tasks::claim(&mut conn, "ws", "task-1", "worker-a", 1_000, 5_000)?
        .expect("claim should succeed");
    let before = task_snapshot(&conn, "ws", "task-1")?;

    let mut failing = transition("op-1", "evt-1", 1, lease.revision, "running");
    failing.checkpoint = Some("cp-1".to_owned());
    failing.deliveries = vec![delivery("retrieval"), delivery("retrieval")];
    let error = tasks::transition(&mut conn, &lease, &failing, 1_100).unwrap_err();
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
    let (_dir, _path, mut conn) = setup()?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    let lease = tasks::claim(&mut conn, "ws", "task-1", "worker-a", 1_000, 5_000)?
        .expect("claim should succeed");

    let mut first = transition("op-1", "evt-1", 1, lease.revision, "done");
    first.deliveries = vec![delivery("retrieval"), delivery("memory")];
    let outcome = tasks::transition(&mut conn, &lease, &first, 1_100)?;
    assert_eq!(outcome, TransitionOutcome::Committed { revision: 2 });

    // A retry after a lost acknowledgement resends the same transition,
    // with its deliveries in any order.
    let mut retry = first.clone();
    retry.deliveries.reverse();
    let outcome = tasks::transition(&mut conn, &lease, &retry, 1_200)?;
    assert_eq!(outcome, TransitionOutcome::AlreadyCommitted { revision: 2 });

    // Reusing the key for a different effect is a conflict, not a retry.
    let mut different = transition("op-1", "evt-2", 2, 2, "other");
    different.deliveries = vec![delivery("analytics")];
    let mut changed_payload = first.clone();
    changed_payload.deliveries[0].payload = "{}".to_owned();
    for conflict in [different, changed_payload] {
        assert_eq!(
            tasks::transition(&mut conn, &lease, &conflict, 1_300)?,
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
    let (_dir, _path, mut conn) = setup()?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    assert!(tasks::create_task(
        &mut conn, "ws", "task-2", "run-2", "queued"
    )?);
    let first = tasks::claim(&mut conn, "ws", "task-1", "worker-a", 1_000, 5_000)?
        .expect("claim should succeed");
    let second = tasks::claim(&mut conn, "ws", "task-2", "worker-b", 1_000, 5_000)?
        .expect("claim should succeed");
    let outcome = tasks::transition(
        &mut conn,
        &first,
        &transition("op-1", "evt-1", 1, first.revision, "done"),
        1_100,
    )?;
    assert_eq!(outcome, TransitionOutcome::Committed { revision: 2 });

    let before = task_snapshot(&conn, "ws", "task-2")?;
    let outcome = tasks::transition(
        &mut conn,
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
    let (_dir, _path, mut conn) = setup()?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    let lease = tasks::claim(&mut conn, "ws", "task-1", "worker-a", 1_000, 5_000)?
        .expect("claim should succeed");
    let mut start = transition("op-1", "evt-1", 1, lease.revision, "done");
    start.deliveries = vec![delivery("retrieval"), delivery("memory")];
    assert_eq!(
        tasks::transition(&mut conn, &lease, &start, 1_100)?,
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
    Ok(())
}

#[test]
fn workspaces_are_isolated() -> Result<()> {
    let (_dir, _path, mut conn) = setup()?;
    assert!(tasks::create_task(
        &mut conn, "ws-a", "shared", "run-a", "queued-a"
    )?);
    assert!(tasks::create_task(
        &mut conn, "ws-b", "shared", "run-b", "queued-b"
    )?);

    let lease_a = tasks::claim(&mut conn, "ws-a", "shared", "worker-a", 1_000, 5_000)?
        .expect("workspace A claim should succeed");
    let lease_b = tasks::claim(&mut conn, "ws-b", "shared", "worker-b", 1_000, 5_000)?
        .expect("workspace B claim should succeed");
    assert_eq!(lease_a.run_id, "run-a");
    assert_eq!(lease_b.run_id, "run-b");

    let mut first_a = transition("op-1", "evt-a", 1, lease_a.revision, "done-a");
    first_a.deliveries = vec![delivery("dest-a")];
    assert_eq!(
        tasks::transition(&mut conn, &lease_a, &first_a, 1_100)?,
        TransitionOutcome::Committed { revision: 2 }
    );
    assert!(tasks::lookup_operation(&conn, "ws-a", "op-1")?.is_some());
    assert!(tasks::lookup_operation(&conn, "ws-b", "op-1")?.is_none());
    assert_eq!(task_snapshot(&conn, "ws-b", "shared")?.0, "queued-b");
    assert_eq!(task_snapshot(&conn, "ws-b", "shared")?.1, 1);

    let mut first_b = transition("op-1", "evt-b", 1, lease_b.revision, "done-b");
    first_b.deliveries = vec![delivery("dest-b")];
    assert_eq!(
        tasks::transition(&mut conn, &lease_b, &first_b, 1_200)?,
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
    let (_dir, _path, mut conn) = setup()?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    let lease = tasks::claim(&mut conn, "ws", "task-1", "worker-a", 1_000, 5_000)?
        .expect("claim should succeed");

    let behind = transition("op-0", "evt-0", 1, 0, "running");
    assert_eq!(
        tasks::transition(&mut conn, &lease, &behind, 1_100)?,
        TransitionOutcome::Stale {
            current_revision: 1,
            current_lease_version: 1,
        }
    );
    assert_eq!(count(&conn, "akidb_task_events")?, 0);

    let current = transition("op-1", "evt-1", 1, lease.revision, "running");
    assert_eq!(
        tasks::transition(&mut conn, &lease, &current, 1_200)?,
        TransitionOutcome::Committed { revision: 2 }
    );

    let one_behind = transition("op-2", "evt-2", 2, 1, "done");
    assert_eq!(
        tasks::transition(&mut conn, &lease, &one_behind, 1_300)?,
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
    let (_dir, _path, mut conn) = setup()?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    let lease = tasks::claim(&mut conn, "ws", "task-1", "worker-a", 1_000, 5_000)?
        .expect("claim should succeed");
    let started = transition("op-1", "evt-1", 1, lease.revision, "running");
    assert_eq!(
        tasks::transition(&mut conn, &lease, &started, 1_100)?,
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
    {
        let mut conn = open(&path)?;
        tasks::install(&conn)?;
        tasks::install(&conn)?;
        assert!(tasks::create_task(
            &mut conn, "ws", "task-1", "run-1", "queued",
        )?);
        let lease = tasks::claim(&mut conn, "ws", "task-1", "worker-a", 1_000, 5_000)?
            .expect("claim should succeed");
        let mut step = transition("op-1", "evt-1", 1, lease.revision, "running");
        step.checkpoint = Some("cp-1".to_owned());
        step.deliveries = vec![delivery("retrieval")];
        assert_eq!(
            tasks::transition(&mut conn, &lease, &step, 1_100)?,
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
    let (_dir, _path, mut conn) = setup()?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    for lease_ms in [0, -1] {
        assert!(tasks::claim(&mut conn, "ws", "task-1", "worker-a", 1_000, lease_ms).is_err());
    }
    let lease = tasks::claim(&mut conn, "ws", "task-1", "worker-a", 1_000, 5_000)?
        .expect("claim should succeed");
    assert!(tasks::renew(&mut conn, &lease, 1_100, 0).is_err());
    let mut start = transition("op-1", "evt-1", 1, lease.revision, "running");
    start.deliveries = vec![delivery("retrieval")];
    tasks::transition(&mut conn, &lease, &start, 1_200)?;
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
    let (_dir, _path, mut conn) = setup()?;
    assert!(tasks::create_task(
        &mut conn, "ws", "task-1", "run-1", "queued"
    )?);
    let lease = tasks::claim(&mut conn, "ws", "task-1", "worker-a", 1_000, 5_000)?
        .expect("claim should succeed");
    let mut other_run = lease.clone();
    other_run.run_id = "run-2".to_owned();
    let before = task_snapshot(&conn, "ws", "task-1")?;
    assert!(matches!(
        tasks::transition(
            &mut conn,
            &other_run,
            &transition("op-1", "evt-1", 1, lease.revision, "done"),
            1_100
        )?,
        TransitionOutcome::Stale { .. }
    ));
    assert!(tasks::renew(&mut conn, &other_run, 1_100, 5_000)?.is_none());
    assert_eq!(task_snapshot(&conn, "ws", "task-1")?, before);
    assert_eq!(count(&conn, "akidb_task_events")?, 0);
    Ok(())
}
