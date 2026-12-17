//! Measure managed batch throughput and contention under matching durability.
use akidb_s::{is_contention, Database, WritePolicy};
use anyhow::{bail, ensure, Context, Result};
use futures_executor::block_on;
use serde_json::json;
use std::{
    env,
    sync::{Arc, Barrier},
    thread,
    time::{Duration, Instant},
};

const UPDATE: &str = "UPDATE counter SET value = value + 1 WHERE id = ?1";
const AUDIT: &str = "INSERT INTO audit(counter_id) VALUES (?1)";

#[derive(Default)]
struct Samples {
    committed: Vec<Duration>,
    exhausted: Vec<Duration>,
}

fn percentile(samples: &[Duration], percent: usize) -> Option<f64> {
    let rank = (samples.len() * percent).div_ceil(100);
    rank.checked_sub(1)
        .map(|index| samples[index].as_secs_f64() * 1000.)
}

fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let [policy, workload, writers, operations, retries] = args.as_slice() else {
        bail!("usage: managed_hotpath automatic|immediate hot|disjoint|mixed[-fk] WRITERS OPERATIONS RETRIES");
    };
    let writer_policy = match policy.as_str() {
        "automatic" => WritePolicy::Automatic,
        "immediate" => WritePolicy::Immediate,
        _ => bail!("expected automatic or immediate"),
    };
    let writers: usize = writers.parse()?;
    let operations: usize = operations.parse()?;
    let retries: u8 = retries.parse()?;
    ensure!((1..=256).contains(&writers) && operations > 0);
    let foreign_keys = workload.ends_with("-fk");
    let hot_writers = match workload.strip_suffix("-fk").unwrap_or(workload) {
        "hot" => writers,
        "disjoint" => 0,
        "mixed" => {
            ensure!(writers >= 3, "mixed requires at least three writers");
            writers.div_ceil(2)
        }
        _ => bail!("expected hot, disjoint or mixed with an optional -fk suffix"),
    };
    let directory = tempfile::tempdir()?;
    let path = directory.path().join("hotpath.db");
    let database = block_on(Database::open(&path))?.with_write_policy(writer_policy);
    block_on(async {
        let session = database.connect().await?;
        ensure!(
            session
                .prepare("PRAGMA synchronous")
                .await?
                .query_row(())
                .await?
                .get::<i64>(0)?
                == 2,
            "expected synchronous=FULL"
        );
        session
            .execute_batch(
                "CREATE TABLE counter(id INTEGER PRIMARY KEY, value INTEGER NOT NULL);
                 CREATE TABLE audit(counter_id INTEGER NOT NULL);",
            )
            .await?;
        for id in 1..=writers as i64 {
            session
                .execute("INSERT INTO counter VALUES (?1, 0)", [id])
                .await?;
        }
        if foreign_keys {
            // Force the managed writer reservation without making the cost
            // of each reference check grow with the audit log.
            session
                .execute(
                    "CREATE TABLE owner(counter_id INTEGER REFERENCES counter(id))",
                    (),
                )
                .await?;
        }
        Ok::<_, anyhow::Error>(())
    })?;

    let barrier = Arc::new(Barrier::new(writers + 1));
    let (elapsed, worker_samples) = thread::scope(|scope| {
        let workers: Vec<_> = (0..writers)
            .map(|writer| {
                let database = &database;
                let barrier = barrier.clone();
                scope.spawn(move || {
                    let id = if writer < hot_writers {
                        1
                    } else {
                        writer as i64 + 1
                    };
                    let mut samples = Samples::default();
                    barrier.wait();
                    block_on(async {
                        for _ in 0..operations {
                            let started = Instant::now();
                            match database
                                .write_batch([(UPDATE, [id]), (AUDIT, [id])], retries)
                                .await
                            {
                                Ok(_) => samples.committed.push(started.elapsed()),
                                Err(error) if is_contention(&error) => {
                                    samples.exhausted.push(started.elapsed())
                                }
                                Err(error) => return Err(error.into()),
                            }
                        }
                        Ok::<_, anyhow::Error>(samples)
                    })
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
    let reopened = block_on(Database::open_existing(path))?;
    block_on(async {
        let session = reopened.connect().await?;
        for (writer, samples) in worker_samples.into_iter().enumerate() {
            if writer < hot_writers {
                hot_committed += samples.committed.len();
            } else {
                verify(&session, writer as i64 + 1, samples.committed.len()).await?;
            }
            committed.extend(samples.committed);
            exhausted.extend(samples.exhausted);
        }
        if hot_writers != 0 {
            verify(&session, 1, hot_committed).await?;
        }
        let totals = session
            .prepare("SELECT (SELECT sum(value) FROM counter), (SELECT count(*) FROM audit)")
            .await?
            .query_row(())
            .await?;
        ensure!(
            totals.get::<i64>(0)? == committed.len() as i64
                && totals.get::<i64>(1)? == committed.len() as i64,
            "reopened totals differ from acknowledged batches"
        );
        let mut integrity = session.query("PRAGMA integrity_check", ()).await?;
        let row = integrity.next().await?.context("integrity check result")?;
        ensure!(row.get::<String>(0)? == "ok");
        Ok::<_, anyhow::Error>(())
    })?;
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
        .prepare("SELECT value, (SELECT count(*) FROM audit WHERE counter_id = ?1) FROM counter WHERE id = ?1")
        .await?
        .query_row([id])
        .await?;
    ensure!(row.get::<i64>(0)? == committed as i64 && row.get::<i64>(1)? == committed as i64);
    Ok(())
}
