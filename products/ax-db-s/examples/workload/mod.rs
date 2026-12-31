use crate::{
    engine::{is_contention, Connection, Engine},
    identify, READ, UPDATE,
};
use anyhow::{anyhow, ensure, Context, Result};
use futures_executor::block_on;
use serde_json::{json, Value};
use std::{
    sync::Barrier,
    thread,
    time::{Duration, Instant},
};

const KEY_STRIDE: usize = 16;

#[derive(Clone, Copy, Debug)]
enum Workload {
    Disjoint,
    Hot,
    Mixed,
}

impl Workload {
    fn writer_key(self, worker: usize) -> i64 {
        match self {
            Self::Hot => 1,
            Self::Disjoint | Self::Mixed => (worker * KEY_STRIDE + 1) as i64,
        }
    }
}

pub async fn benchmark(engine: Engine, writers: usize, operations: usize) -> Result<Value> {
    ensure!(
        (1..=32).contains(&writers),
        "writers must be between 1 and 32"
    );
    ensure!(
        (1..=100_000).contains(&operations),
        "transactions per worker must be between 1 and 100000"
    );
    let directory = tempfile::tempdir()?;
    let mut results = Vec::new();
    for workload in [Workload::Disjoint, Workload::Hot, Workload::Mixed] {
        let path = directory.path().join(format!("{workload:?}.db"));
        let database = engine.open(&path).await?;
        let setup = database.connect().await?;
        let identity = identify(&setup, engine).await?;
        setup.execute(
            "CREATE TABLE ledger (id INTEGER PRIMARY KEY, value INTEGER NOT NULL, pad BLOB NOT NULL)",
            &[],
        ).await?;
        setup.execute("BEGIN", &[]).await?;
        for id in 1..=(writers * KEY_STRIDE) as i64 {
            setup
                .execute("INSERT INTO ledger VALUES (?1, 0, zeroblob(512))", &[id])
                .await?;
        }
        setup.execute("COMMIT", &[]).await?;

        let readers = usize::from(matches!(workload, Workload::Mixed));
        let mut connections = Vec::new();
        for _ in 0..(writers + readers) {
            let connection = database.connect().await?;
            connection.verify_configuration(engine).await?;
            connections.push(connection);
        }
        let ready = Barrier::new(connections.len());
        let samples = thread::scope(|scope| -> Result<_> {
            let jobs: Vec<_> = connections
                .into_iter()
                .enumerate()
                .map(|(worker, connection)| {
                    let ready = &ready;
                    scope.spawn(move || {
                        ready.wait();
                        block_on(sessions(
                            connection,
                            engine,
                            workload.writer_key(worker),
                            worker < writers,
                            worker,
                            operations,
                        ))
                    })
                })
                .collect();
            jobs.into_iter()
                .map(|job| {
                    job.join()
                        .map_err(|_| anyhow!("benchmark worker panicked"))?
                })
                .collect::<Result<Vec<_>>>()
        })?;

        ensure!(
            setup.integer("SELECT SUM(value) FROM ledger", &[]).await?
                == (writers * operations) as i64
        );
        for worker in 0..if matches!(workload, Workload::Hot) {
            1
        } else {
            writers
        } {
            let expected = match workload {
                Workload::Hot => writers * operations,
                Workload::Disjoint | Workload::Mixed => operations,
            };
            ensure!(setup.integer(READ, &[workload.writer_key(worker)]).await? == expected as i64);
        }
        results.push(json!({
            "identity": identity,
            "workload": format!("{workload:?}"),
            "writers": writers,
            "readers": readers,
            "elapsed_seconds": elapsed(&samples).as_secs_f64(),
            "writes": metrics(&samples[..writers]),
            "reads": if readers == 0 { None } else { Some(metrics(&samples[writers..])) },
        }));
    }
    Ok(json!(results))
}

struct Samples {
    started: Instant,
    finished: Instant,
    latencies: Vec<Duration>,
    conflicts: usize,
}

async fn sessions(
    connection: Connection,
    engine: Engine,
    key: i64,
    write: bool,
    worker: usize,
    operations: usize,
) -> Result<Samples> {
    let mut latencies = Vec::with_capacity(operations);
    let mut conflicts = 0;
    let begin = if write { engine.begin_write() } else { "BEGIN" };
    let session_start = Instant::now();
    for operation in 0..operations {
        let started = Instant::now();
        let mut retries = 0;
        loop {
            let result = async {
                connection.execute(begin, &[]).await?;
                if write {
                    connection.execute(UPDATE, &[key]).await?;
                } else {
                    let before = connection.integer(READ, &[1]).await?;
                    thread::yield_now();
                    ensure!(
                        before == connection.integer(READ, &[1]).await?,
                        "unstable reader snapshot"
                    );
                }
                connection.execute("COMMIT", &[]).await
            }
            .await;
            match result {
                Ok(()) => break,
                Err(error) => {
                    connection
                        .rollback_if_active()
                        .await
                        .with_context(|| format!("rollback failed after {error:#}"))?;
                    if !is_contention(&error) || started.elapsed() >= Duration::from_secs(5) {
                        return Err(
                            error.context(format!("worker {worker} transaction {operation}"))
                        );
                    }
                    conflicts += 1;
                    retries += 1;
                    let backoff = 50_u64 << retries.min(6);
                    let jitter = ((worker + 1) * 31 + operation * 17 + retries * 53) as u64;
                    thread::sleep(Duration::from_micros(backoff + jitter % backoff));
                }
            }
        }
        latencies.push(started.elapsed());
    }
    Ok(Samples {
        started: session_start,
        finished: Instant::now(),
        latencies,
        conflicts,
    })
}

fn elapsed(samples: &[Samples]) -> Duration {
    let first = samples.iter().map(|s| s.started).min().unwrap();
    let last = samples.iter().map(|s| s.finished).max().unwrap();
    last.duration_since(first)
}

fn metrics(samples: &[Samples]) -> Value {
    let seconds = elapsed(samples).as_secs_f64();
    let mut latencies: Vec<_> = samples
        .iter()
        .flat_map(|sample| &sample.latencies)
        .collect();
    latencies.sort_unstable();
    let percentile_ms =
        |p: usize| latencies[(latencies.len() * p).div_ceil(100) - 1].as_secs_f64() * 1e3;
    json!({
        "committed": latencies.len(),
        "contention_retries": samples.iter().map(|sample| sample.conflicts).sum::<usize>(),
        "elapsed_seconds": seconds,
        "transactions_per_second": latencies.len() as f64 / seconds,
        "p50_ms_including_retries": percentile_ms(50),
        "p95_ms_including_retries": percentile_ms(95),
    })
}
