//! Measure an unrelated update on a database with one immediate foreign key.
//! Time complete managed transactions, including connection setup and commit.
use akidb_s::Database;
use anyhow::{ensure, Result};
use futures_executor::block_on;
use serde_json::json;
use std::time::Instant;

const TRIALS: usize = 11;

fn main() -> Result<()> {
    block_on(async {
        for indexed in [false, true] {
            for rows in [0, 1_000, 10_000, 50_000] {
                measure(rows, indexed).await?;
            }
        }
        Ok(())
    })
}

async fn measure(rows: i64, indexed: bool) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = Database::open(dir.path().join("work.db")).await?;
    let setup = db.connect().await?;
    setup
        .execute_batch(
            "CREATE TABLE parent(id INTEGER PRIMARY KEY);
         CREATE TABLE child(k INTEGER REFERENCES parent(id));
         CREATE TABLE ticks(v INTEGER NOT NULL);
         INSERT INTO ticks VALUES(0);",
        )
        .await?;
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
                "updates": updates,
                "trials": TRIALS,
                "median_ms": elapsed[TRIALS / 2].as_secs_f64() * 1_000.,
            })
        );
    }
    Ok(())
}
