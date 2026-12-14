//! Observe the ordinary file open path from a separate executable.
use anyhow::{ensure, Result};
use std::{env, path::Path, process::Command};

const SEED: &str = "CREATE TABLE t(value INTEGER); INSERT INTO t VALUES(1)";
const READ: &str = "SELECT value FROM t";
const WRITE: &str = "UPDATE t SET value=2";
const CHILD_DB: &str = "AKIDB_S_CHILD_PROBE_DB";

fn probe(test: &str, path: &Path, expected: &str) -> Result<()> {
    let output = Command::new(env::current_exe()?)
        .args(["--exact", test, "--nocapture"])
        .env(CHILD_DB, path)
        .output()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    // With RUST_TEST_THREADS=1 libtest prefixes the child's first line.
    ensure!(
        output.status.success() && stdout.split_ascii_whitespace().any(|word| word == expected),
        "expected {expected}, got {stdout} {}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(())
}

#[test]
fn sqlite_process_reads_only_committed_rows() -> Result<()> {
    if let Some(path) = env::var_os(CHILD_DB) {
        let value: i64 = akidb_s::open(path)?.query_row(READ, [], |row| row.get(0))?;
        println!("value={value}");
        return Ok(());
    }
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("stock.db");
    let read = |expected| probe("sqlite_process_reads_only_committed_rows", &path, expected);
    let mut db = akidb_s::open(&path)?;
    db.execute_batch(SEED)?;
    read("value=1")?;
    let tx = db.transaction()?;
    tx.execute(WRITE, [])?;
    read("value=1")?;
    tx.commit()?;
    drop(db);
    read("value=2")
}

#[cfg(feature = "turso-preview")]
#[test]
fn mvcc_process_waits_for_the_owner_to_close() -> Result<()> {
    use akidb_s::{Database, Error};
    futures_executor::block_on(async {
        if let Some(path) = env::var_os(CHILD_DB) {
            match Database::open(path).await {
                Err(Error::Turso(e)) if e.to_string().contains("Locking error") => {
                    println!("locked");
                }
                #[cfg(windows)]
                Err(Error::Io(e)) if e.raw_os_error() == Some(33) => println!("locked"),
                result => {
                    let session = result?.connect().await?;
                    let value = session
                        .prepare(READ)
                        .await?
                        .query_row(())
                        .await?
                        .get::<i64>(0)?;
                    println!("value={value}");
                }
            }
            return Ok(());
        }
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("native.db");
        let read = |expected| probe("mvcc_process_waits_for_the_owner_to_close", &path, expected);
        let db = Database::open(&path).await?;
        let mut session = db.connect().await?;
        session.execute_batch(SEED).await?;
        read("locked")?;
        // A second handle in the owner must not release the process lock.
        drop(Database::open(&path).await?);
        read("locked")?;
        let tx = session.transaction().await?;
        tx.execute(WRITE, ()).await?;
        read("locked")?;
        tx.commit().await?;
        drop((session, db));
        read("value=2")
    })
}
