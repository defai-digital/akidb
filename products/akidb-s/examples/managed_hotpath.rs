//! Compare application batch throughput and contention with synchronous=FULL.
use akidb_s::{
    is_contention, open, open_existing, rusqlite, turso, Database, Session, WritePolicy,
};
use anyhow::{bail, ensure, Context, Result};
use futures_executor::block_on;
use serde_json::json;
use std::{
    env,
    path::Path,
    sync::{Arc, Barrier, Mutex},
    thread,
    time::{Duration, Instant},
};

const UPDATE: &str = "UPDATE counter SET value = value + 1 WHERE id = ?1";
const AUDIT: &str = "INSERT INTO audit(counter_id) VALUES (?1)";
const COUNTER_AND_AUDIT: &str =
    "SELECT value, (SELECT count(*) FROM audit WHERE counter_id = ?1) FROM counter WHERE id = ?1";

#[derive(Default)]
struct Samples {
    committed: Vec<Duration>,
    exhausted: Vec<Duration>,
    session_reopens: usize,
}

enum Writer<'a> {
    Sqlite {
        connection: rusqlite::Connection,
        queue: Option<&'a Mutex<()>>,
    },
    Batch(&'a Database),
    Managed {
        database: &'a Database,
        session: Session,
        reopens: usize,
    },
}

impl<'a> Writer<'a> {
    fn open(
        database: Option<&'a Database>,
        path: &Path,
        reuse_session: bool,
        queue: Option<&'a Mutex<()>>,
    ) -> Result<Self> {
        match database {
            Some(database) if reuse_session => block_on(async {
                let session = database.connect().await?;
                verify_mvcc_configuration(&session).await?;
                Ok(Self::Managed {
                    database,
                    session,
                    reopens: 0,
                })
            }),
            Some(database) => Ok(Self::Batch(database)),
            None => {
                let connection = open_existing(path)?;
                ensure!(
                    connection.query_row("PRAGMA synchronous", [], |row| row.get::<_, i64>(0))?
                        == 2,
                    "expected synchronous=FULL"
                );
                ensure!(
                    connection.query_row("PRAGMA foreign_keys", [], |row| row.get::<_, i64>(0))?
                        == 1,
                    "expected foreign_keys=ON"
                );
                ensure!(
                    connection
                        .query_row("PRAGMA journal_mode", [], |row| row.get::<_, String>(0))?
                        == "wal",
                    "expected journal_mode=WAL"
                );
                Ok(Self::Sqlite { connection, queue })
            }
        }
    }

    fn write(&mut self, id: i64, retries: u8) -> Result<bool> {
        match self {
            Self::Sqlite { connection, queue } => {
                // Optional host-level writer admission for the single-file
                // SQLite application. The measured latency includes waiting.
                let _permit = queue.map(|queue| queue.lock().expect("SQLite writer panicked"));
                sqlite_batch(connection, id, retries)
            }
            Self::Managed {
                database,
                session,
                reopens,
            } => block_on(managed_batch(database, session, reopens, id, retries)),
            Self::Batch(database) => {
                match block_on(database.write_batch([(UPDATE, [id]), (AUDIT, [id])], retries)) {
                    Ok(_) => Ok(true),
                    Err(error) if is_contention(&error) => Ok(false),
                    Err(error) => Err(error.into()),
                }
            }
        }
    }

    fn session_reopens(&self) -> usize {
        match self {
            Self::Managed { reopens, .. } => *reopens,
            _ => 0,
        }
    }
}

fn percentile(samples: &[Duration], percent: usize) -> Option<f64> {
    let rank = (samples.len() * percent).div_ceil(100);
    rank.checked_sub(1)
        .map(|index| samples[index].as_secs_f64() * 1000.)
}

fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let [policy, workload, writers, operations, retries] = args.as_slice() else {
        bail!("usage: managed_hotpath sqlite[-queued]|automatic[-session]|immediate[-session] hot|disjoint|mixed[-fk|-audit-fk] WRITERS OPERATIONS RETRIES");
    };
    let reuse_session = policy.ends_with("-session");
    let writer_policy = match policy.as_str() {
        "sqlite" | "sqlite-queued" => None,
        "automatic" | "automatic-session" => Some(WritePolicy::Automatic),
        "immediate" | "immediate-session" => Some(WritePolicy::Immediate),
        _ => bail!("expected sqlite, sqlite-queued, automatic, immediate, automatic-session or immediate-session"),
    };
    let writers: usize = writers.parse()?;
    let operations: usize = operations.parse()?;
    let retries: u8 = retries.parse()?;
    ensure!((1..=256).contains(&writers) && operations > 0);
    let audit_fk = workload.ends_with("-audit-fk");
    let reservation_only = !audit_fk && workload.ends_with("-fk");
    let shape = workload
        .strip_suffix("-audit-fk")
        .or_else(|| workload.strip_suffix("-fk"))
        .unwrap_or(workload);
    let hot_writers = match shape {
        "hot" => writers,
        "disjoint" => 0,
        "mixed" => {
            ensure!(writers >= 3, "mixed requires at least three writers");
            writers.div_ceil(2)
        }
        _ => bail!("expected hot, disjoint or mixed with an optional -fk or -audit-fk suffix"),
    };
    let directory = tempfile::tempdir()?;
    let path = directory.path().join("hotpath.db");
    let mut schema =
        String::from("CREATE TABLE counter(id INTEGER PRIMARY KEY, value INTEGER NOT NULL);");
    if audit_fk {
        schema.push_str(
            "CREATE TABLE audit(counter_id INTEGER NOT NULL REFERENCES counter(id));
             CREATE INDEX audit_counter ON audit(counter_id);",
        );
    } else {
        schema.push_str("CREATE TABLE audit(counter_id INTEGER NOT NULL);");
    }
    if reservation_only {
        // Preserve the historical -fk workload that reserves the writer
        // without growing the foreign-key validation cost with the audit log.
        schema.push_str("CREATE TABLE owner(counter_id INTEGER REFERENCES counter(id));");
    }
    for id in 1..=writers {
        schema.push_str(&format!("INSERT INTO counter VALUES ({id}, 0);"));
    }
    let database = match writer_policy {
        Some(policy) => Some(block_on(async {
            let database = Database::open(&path).await?.with_write_policy(policy);
            let session = database.connect().await?;
            verify_mvcc_configuration(&session).await?;
            session.execute_batch(&schema).await?;
            Ok::<_, anyhow::Error>(database)
        })?),
        None => {
            open(&path)?.execute_batch(&schema)?;
            None
        }
    };

    let queue = (policy == "sqlite-queued").then(|| Mutex::new(()));
    let barrier = Arc::new(Barrier::new(writers + 1));
    let (elapsed, worker_samples) = thread::scope(|scope| {
        let workers: Vec<_> = (0..writers)
            .map(|writer| {
                let database = &database;
                let path = &path;
                let queue = queue.as_ref();
                let barrier = barrier.clone();
                scope.spawn(move || {
                    let id = if writer < hot_writers {
                        1
                    } else {
                        writer as i64 + 1
                    };
                    let mut samples = Samples::default();
                    barrier.wait();
                    let mut worker = Writer::open(database.as_ref(), path, reuse_session, queue)?;
                    for _ in 0..operations {
                        let started = Instant::now();
                        if worker.write(id, retries)? {
                            samples.committed.push(started.elapsed());
                        } else {
                            samples.exhausted.push(started.elapsed());
                        }
                    }
                    samples.session_reopens = worker.session_reopens();
                    Ok::<_, anyhow::Error>(samples)
                })
            })
            .collect();
        let started = Instant::now();
        barrier.wait();
        let samples = workers
            .into_iter()
            .map(|worker| {
                worker
                    .join()
                    .map_err(|_| anyhow::anyhow!("worker panicked"))?
            })
            .collect::<Result<Vec<_>>>()?;
        Ok::<_, anyhow::Error>((started.elapsed(), samples))
    })?;
    drop(database);
    let mut committed = Vec::new();
    let mut exhausted = Vec::new();
    let mut hot_committed = 0;
    let mut session_reopens = 0;
    let mut expected = vec![0; writers];
    for (writer, samples) in worker_samples.into_iter().enumerate() {
        let target = if writer < hot_writers { 0 } else { writer };
        expected[target] += samples.committed.len();
        if writer < hot_writers {
            hot_committed += samples.committed.len();
        }
        committed.extend(samples.committed);
        exhausted.extend(samples.exhausted);
        session_reopens += samples.session_reopens;
    }
    let audit_path = if writer_policy.is_some() {
        let export = directory.path().join("verified.sqlite");
        block_on(async {
            let reopened = Database::open_existing(&path).await?;
            let session = reopened.connect().await?;
            for (index, count) in expected.iter().enumerate() {
                verify(&session, index as i64 + 1, *count).await?;
            }
            let mut integrity = session.query("PRAGMA integrity_check", ()).await?;
            let row = integrity.next().await?.context("integrity check result")?;
            ensure!(row.get::<String>(0)? == "ok");
            drop(integrity);
            drop(session);
            reopened.export_sqlite(&export).await?;
            Ok::<_, anyhow::Error>(())
        })?;
        export
    } else {
        path
    };
    let stock = open_existing(audit_path)?;
    verify_sqlite(&stock, &expected)?;
    ensure!(committed.len() + exhausted.len() == writers * operations);
    // Results were joined in writer order, with the shared counter first.
    let (hot, disjoint) = committed.split_at_mut(hot_committed);
    hot.sort_unstable();
    disjoint.sort_unstable();
    let hot_p99 = percentile(hot, 99);
    let disjoint_p99 = percentile(disjoint, 99);
    let hot_exhausted = hot_writers * operations - hot_committed;
    committed.sort_unstable();
    exhausted.sort_unstable();
    println!(
        "{}",
        json!({
            "policy": policy,
            "engine": if writer_policy.is_some() { "turso" } else { "sqlite" },
            "connection_lifetime": if writer_policy.is_some() && !reuse_session { "per-attempt" } else { "per-worker" },
            "session_reopens": session_reopens,
            "foreign_key_profile": if audit_fk { "audit" } else if reservation_only { "reservation-only" } else { "none" },
            "workload": workload,
            "writers": writers,
            "hot_writers": hot_writers,
            "hot_exhausted": hot_exhausted,
            "disjoint_exhausted": exhausted.len() - hot_exhausted,
            "hot_committed_p99_ms": hot_p99,
            "disjoint_committed_p99_ms": disjoint_p99,
            "operations_per_writer": operations,
            "max_retries": retries,
            "committed": committed.len(),
            "exhausted": exhausted.len(),
            "elapsed_seconds": elapsed.as_secs_f64(),
            "commits_per_second": committed.len() as f64 / elapsed.as_secs_f64(),
            "committed_p50_ms": percentile(&committed, 50),
            "committed_p95_ms": percentile(&committed, 95),
            "committed_p99_ms": percentile(&committed, 99),
            "exhausted_p95_ms": percentile(&exhausted, 95),
        })
    );
    Ok(())
}

async fn verify(session: &akidb_s::Session, id: i64, committed: usize) -> Result<()> {
    let row = session
        .prepare(COUNTER_AND_AUDIT)
        .await?
        .query_row([id])
        .await?;
    ensure!(row.get::<i64>(0)? == committed as i64 && row.get::<i64>(1)? == committed as i64);
    Ok(())
}

async fn verify_mvcc_configuration(session: &Session) -> Result<()> {
    for (pragma, expected) in [("PRAGMA synchronous", 2), ("PRAGMA foreign_keys", 1)] {
        let actual: i64 = session.prepare(pragma).await?.query_row(()).await?.get(0)?;
        ensure!(
            actual == expected,
            "{pragma} returned {actual}, expected {expected}"
        );
    }
    let mode: String = session
        .prepare("PRAGMA journal_mode")
        .await?
        .query_row(())
        .await?
        .get(0)?;
    ensure!(mode == "mvcc", "expected journal_mode=mvcc");
    Ok(())
}

fn sqlite_batch(connection: &mut rusqlite::Connection, id: i64, retries: u8) -> Result<bool> {
    for retry in 0..=retries {
        let result = (|| -> rusqlite::Result<()> {
            let tx =
                connection.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            tx.prepare_cached(UPDATE)?.execute([id])?;
            tx.prepare_cached(AUDIT)?.execute([id])?;
            tx.commit()
        })();
        match result {
            Ok(()) => return Ok(true),
            Err(error)
                if matches!(
                    error.sqlite_error_code(),
                    Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
                ) =>
            {
                ensure!(
                    connection.is_autocommit(),
                    "contention left an active SQLite transaction"
                );
                if retry == retries {
                    return Ok(false);
                }
                thread::sleep(Duration::from_micros(100 << retry.min(6)));
            }
            Err(error) => return Err(error.into()),
        }
    }
    unreachable!("the last attempt returns its outcome")
}

async fn managed_attempt(session: &mut Session, id: i64) -> turso::Result<()> {
    let tx = session.transaction().await?;
    let result = async {
        tx.prepare_cached(UPDATE).await?.execute([id]).await?;
        tx.prepare_cached(AUDIT).await?.execute([id]).await?;
        Ok::<_, turso::Error>(())
    }
    .await;
    match result {
        Ok(()) => tx.commit().await,
        Err(error) => match tx.rollback().await {
            Ok(()) => Err(error),
            Err(rollback_error) => Err(turso::Error::BatchRollbackFailed {
                error: Box::new(error),
                rollback_error: Box::new(rollback_error),
            }),
        },
    }
}

async fn managed_batch(
    database: &Database,
    session: &mut Session,
    reopens: &mut usize,
    id: i64,
    retries: u8,
) -> Result<bool> {
    for retry in 0..=retries {
        match managed_attempt(session, id).await {
            Ok(()) => return Ok(true),
            Err(error) if is_contention(&error) => {
                if session.is_discarded()? {
                    // Only reconnect for the same retryable errors
                    // recognized by write_batch.
                    *session = database.connect().await?;
                    *reopens += 1;
                } else {
                    ensure!(
                        session.is_autocommit()?,
                        "contention left an active managed transaction"
                    );
                }
                if retry == retries {
                    return Ok(false);
                }
                // Each worker owns a thread. Match the retry backoff used by
                // SQLite and write_batch without sharing the batch queue.
                thread::sleep(Duration::from_micros(100 << retry.min(6)));
            }
            Err(error) => return Err(error.into()),
        }
    }
    unreachable!("the last attempt returns its outcome")
}

fn verify_sqlite(connection: &rusqlite::Connection, expected: &[usize]) -> Result<()> {
    let mut statement = connection.prepare(COUNTER_AND_AUDIT)?;
    for (index, count) in expected.iter().enumerate() {
        let row = statement.query_row([index as i64 + 1], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
        })?;
        ensure!(row == (*count as i64, *count as i64));
    }
    let totals = connection.query_row(
        "SELECT (SELECT sum(value) FROM counter), (SELECT count(*) FROM audit)",
        [],
        |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
    )?;
    let count = expected.iter().sum::<usize>() as i64;
    ensure!(
        totals == (count, count),
        "reopened totals differ from acknowledged batches"
    );
    ensure!(
        connection.query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))? == "ok"
    );
    ensure!(!connection.prepare("PRAGMA foreign_key_check")?.exists([])?);
    Ok(())
}
