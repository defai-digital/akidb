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

#[cfg(feature = "mvcc")]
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

#[cfg(feature = "mvcc")]
#[test]
fn mvcc_owner_exit_releases_lock_and_discards_pending_managed_writes() -> Result<()> {
    use akidb_s::{Database, WritePolicy};
    use futures_executor::block_on;
    use std::{
        fs,
        io::{Read, Write},
        process::Stdio,
        thread,
        time::{Duration, Instant},
    };

    const TEST: &str = "mvcc_owner_exit_releases_lock_and_discards_pending_managed_writes";
    if let Some(directory) = env::var_os(CHILD_DB) {
        return block_on(async {
            let directory = Path::new(&directory);
            let db = Database::open(directory.join("owner.db"))
                .await?
                .with_write_policy(WritePolicy::Immediate);
            let mut owner = db.connect().await?;
            owner.execute_batch(SEED).await?;
            let tx = owner.transaction().await?;
            tx.execute(WRITE, ()).await?;
            // The parent owns this directory and terminates this child only.
            fs::File::create_new(directory.join("ready"))?.write_all(b"pending")?;
            let mut byte = [0];
            std::io::stdin().read_exact(&mut byte)?;
            anyhow::bail!("unexpected end of owner probe")
        });
    }

    let dir = tempfile::tempdir()?;
    let path = dir.path().join("owner.db");
    let mut child = Command::new(env::current_exe()?)
        .args(["--exact", TEST, "--nocapture"])
        .env(CHILD_DB, dir.path())
        .env("TMPDIR", dir.path())
        .env("TMP", dir.path())
        .env("TEMP", dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()?;
    let wait = (|| -> Result<()> {
        let deadline = Instant::now() + Duration::from_secs(30);
        while !dir.path().join("ready").try_exists()? {
            ensure!(
                child.try_wait()?.is_none(),
                "writer stopped before its signal"
            );
            ensure!(Instant::now() < deadline, "writer startup timed out");
            thread::sleep(Duration::from_millis(10));
        }
        ensure!(
            block_on(Database::open_existing(&path)).is_err(),
            "two owners"
        );
        Ok(())
    })();
    let killed = child.kill();
    let status = child.wait()?;
    wait?;
    killed?;
    ensure!(!status.success());

    // An operator selecting the wrong engine must not consume the journals
    // required to recover committed state after an interrupted transaction.
    let capture = || -> Result<std::collections::BTreeMap<_, _>> {
        let mut files = std::collections::BTreeMap::new();
        for entry in dir.path().read_dir()? {
            let entry = entry?;
            if entry.file_name().to_string_lossy().starts_with("owner.db") {
                files.insert(entry.file_name(), fs::read(entry.path())?);
            }
        }
        Ok(files)
    };
    let before = capture()?;
    ensure!(before.len() > 1, "expected recovery journals");
    ensure!(akidb_s::open(&path).is_err());
    ensure!(
        capture()? == before,
        "SQLite open changed MVCC recovery files"
    );
    ensure!(akidb_s::open_existing(&path).is_err());
    ensure!(
        capture()? == before,
        "SQLite reopen changed MVCC recovery files"
    );

    block_on(async {
        let db = Database::open_existing(&path).await?;
        let session = db.connect().await?;
        let value = session
            .prepare(READ)
            .await?
            .query_row(())
            .await?
            .get::<i64>(0)?;
        ensure!(value == 1, "unexpected uncommitted value {value}");
        ensure!(session.execute(WRITE, ()).await? == 1);
        drop((session, db));
        probe(
            "mvcc_process_waits_for_the_owner_to_close",
            &path,
            "value=2",
        )
    })
}

#[test]
fn sqlite_another_process_can_write_only_after_the_writer_releases() -> Result<()> {
    use akidb_s::{open_existing, rusqlite};
    use std::time::Duration;
    const TEST: &str = "sqlite_another_process_can_write_only_after_the_writer_releases";
    if let Some(path) = env::var_os(CHILD_DB) {
        let db = open_existing(path)?;
        db.busy_timeout(Duration::ZERO)?;
        match db.execute(WRITE, []) {
            Err(e) if e.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy) => {
                println!("busy")
            }
            result => {
                ensure!(result? == 1);
                println!("written");
            }
        }
        return Ok(());
    }
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("writer.sqlite");
    let mut db = akidb_s::open(&path)?;
    db.execute_batch(SEED)?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    tx.execute("UPDATE t SET value=10", [])?;
    probe(TEST, &path, "busy")?;
    tx.rollback()?;
    probe(TEST, &path, "written")?;
    let value: i64 = db.query_row(READ, [], |r| r.get(0))?;
    ensure!(value == 2);
    Ok(())
}
