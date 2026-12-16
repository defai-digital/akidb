//! Measure updates next to a large immediate foreign key relation.
//! Time complete managed transactions, including connection setup and commit.
//! Pass `--related` to give the updated table its own small FK relation.
use akidb_s::Database;
use anyhow::{ensure, Result};
use futures_executor::block_on;
use serde_json::json;
use std::time::Instant;

const TRIALS: usize = 11;

fn main() -> Result<()> {
    let related = std::env::args().skip(1).any(|arg| arg == "--related");
    block_on(async {
        for indexed in [false, true] {
            for rows in [0, 1_000, 10_000, 50_000] {
                measure(rows, indexed, related).await?;
            }
        }
        Ok(())
    })
}

async fn measure(rows: i64, indexed: bool, related: bool) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = Database::open(dir.path().join("work.db")).await?;
    let setup = db.connect().await?;
    setup
        .execute_batch(
            "CREATE TABLE parent(id INTEGER PRIMARY KEY);
                         CREATE TABLE child(k INTEGER REFERENCES parent(id));",
        )
        .await?;
    let ticks = if related {
        "CREATE TABLE job(id INTEGER PRIMARY KEY);
         INSERT INTO job VALUES(1);
         CREATE TABLE ticks(v INTEGER NOT NULL, job_id INTEGER REFERENCES job(id));
         INSERT INTO ticks VALUES(0, 1);"
    } else {
        "CREATE TABLE ticks(v INTEGER NOT NULL); INSERT INTO ticks VALUES(0);"
    };
    setup.execute_batch(ticks).await?;
    if indexed {
        setup
            .execute("CREATE INDEX child_k ON child(k)", ())
            .await?;
    }
    if rows > 0 {
        setup
            .execute_batch(format!(
                "WITH RECURSIVE gen(x) AS (
                 SELECT 1 UNION ALL SELECT x+1 FROM gen WHERE x<{rows}
             ) INSERT INTO parent SELECT x FROM gen;
             INSERT INTO child SELECT id FROM parent;"
            ))
            .await?;
    }
    let mut expected = 0;
    for updates in [1, 10] {
        let mut elapsed = Vec::with_capacity(TRIALS);
        for _ in 0..TRIALS {
            let start = Instant::now();
            db.with_transaction(async |tx| {
                for _ in 0..updates {
                    tx.execute("UPDATE ticks SET v=v+1", ()).await?;
                }
                Ok(())
            })
            .await?;
            elapsed.push(start.elapsed());
            expected += updates;
        }
        elapsed.sort_unstable();
        let result = setup
            .prepare("SELECT v, (SELECT count(*) FROM child) FROM ticks")
            .await?
            .query_row(())
            .await?;
        ensure!(result.get::<i64>(0)? == expected && result.get::<i64>(1)? == rows);
        println!(
            "{}",
            json!({
                "child_rows": rows,
                "indexed": indexed,
                "related": related,
                "updates": updates,
                "trials": TRIALS,
                "median_ms": elapsed[TRIALS / 2].as_secs_f64() * 1_000.,
            })
        );
    }
    Ok(())
}
