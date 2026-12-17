//! Measure repeated SQL through the managed APIs, including driver execution.
//! Build the inputs before timing. Check every row after closing and reopening.
use akidb_s::{turso::Value, Database};
use anyhow::{ensure, Context, Result};
use futures_executor::block_on;
use serde_json::json;
use std::time::Instant;

fn main() -> Result<()> {
    block_on(async {
        measure(800, 0, "").await?;
        // Isolate SQL length without adding slots or changing the query plan.
        let metadata = " /* query metadata ?999 :ignored @unused */".repeat(96);
        measure(800, 0, &metadata).await?;
        measure(128, 256 * 1024, "").await
    })
}

async fn measure(count: i64, blob_bytes: usize, suffix: &str) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("inputs.db");
    let db = Database::open(&path).await?;
    let setup = db.connect().await?;
    setup
        .execute("CREATE TABLE points(id INTEGER PRIMARY KEY, value)", ())
        .await?;
    let sync = setup
        .prepare("PRAGMA synchronous")
        .await?
        .query_row(())
        .await?;
    ensure!(sync.get::<i64>(0)? == 2, "expected synchronous=FULL");
    drop(setup);

    let insert = format!("INSERT INTO points VALUES(?1, ?2){suffix}");
    let value = |id: i64| {
        if blob_bytes == 0 {
            Value::Integer(19 * id + 7)
        } else {
            Value::Blob(vec![id as u8; blob_bytes])
        }
    };
    let batch: Vec<_> = (1..=count)
        .map(|id| (insert.clone(), (id, value(id))))
        .collect();
    let start = Instant::now();
    let results = db.write_batch(batch, 0).await?;
    let elapsed = start.elapsed();
    ensure!(results.len() == count as usize && results.iter().all(|r| r.rows_affected() == 1));
    drop(db);

    let reopened = Database::open_existing(&path).await?;
    let session = reopened.connect().await?;
    let mut rows = session
        .query("SELECT id, value FROM points ORDER BY id", ())
        .await?;
    for id in 1..=count {
        let row = rows.next().await?.context("missing row")?;
        ensure!(row.get::<i64>(0)? == id && row.get_value(1)? == value(id));
    }
    ensure!(rows.next().await?.is_none(), "unexpected extra row");
    drop(rows);
    println!(
        "{}",
        json!({
            "operation":"write_batch", "rows":count, "sql_bytes":insert.len(),
            "blob_bytes":blob_bytes, "elapsed_ns":elapsed.as_nanos()
        })
    );

    if blob_bytes == 0 {
        let select = format!("SELECT value FROM points WHERE id=?1{suffix}");
        let mut statement = session.prepare_cached(&select).await?;
        let keys: Vec<_> = (0..4000).map(|i| i * 17 % count + 1).collect();
        for &id in &keys[..8] {
            ensure!(statement.query_row([id]).await?.get_value(0)? == value(id));
        }
        let mut actual = Vec::with_capacity(keys.len());
        let start = Instant::now();
        for &id in &keys {
            actual.push(statement.query_row([id]).await?.get::<i64>(0)?);
        }
        let elapsed = start.elapsed();
        ensure!(actual.iter().copied().eq(keys.iter().map(|id| 19 * id + 7)));
        println!(
            "{}",
            json!({
                "operation":"query_row", "rows":keys.len(), "sql_bytes":select.len(),
                "elapsed_ns":elapsed.as_nanos()
            })
        );
    }
    Ok(())
}
