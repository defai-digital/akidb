//! Recreate the final durable state before a TRUNCATE checkpoint clears the WAL.
#![cfg(feature = "turso-preview")]

use akidb_s::{rusqlite, turso, Database};
use anyhow::Result;
use futures_executor::block_on;
use std::{fs, path::Path};

async fn checkpoint_image(path: &Path) -> Result<()> {
    // A passive checkpoint leaves the same three files as a process killed
    // after syncing the database and truncating the log, before WAL truncate.
    let source = path.with_file_name("source.db");
    drop(Database::open(&source).await?);
    let db = turso::Builder::new_local(source.to_str().unwrap())
        .experimental_mvcc_passive_checkpoint(true)
        .build()
        .await?;
    let conn = db.connect()?;
    conn.execute_batch(
        "PRAGMA mvcc_checkpoint_threshold=-1;
         CREATE TABLE ledger(id INTEGER PRIMARY KEY, data BLOB);",
    )
    .await?;
    // Multiple logical transactions become a single physical WAL commit.
    conn.execute("INSERT INTO ledger VALUES(1, zeroblob(16384))", ())
        .await?;
    conn.execute("INSERT INTO ledger VALUES(2, x'ABCD')", ())
        .await?;
    let status = conn
        .prepare("PRAGMA wal_checkpoint(PASSIVE)")
        .await?
        .query_row(())
        .await?;
    assert_eq!(status.get::<i64>(0)?, 0);
    for ext in ["db", "db-wal", "db-log"] {
        fs::copy(source.with_extension(ext), path.with_extension(ext))?;
    }
    assert!(path.with_extension("db-wal").metadata()?.len() > 32);
    assert_eq!(path.with_extension("db-log").metadata()?.len(), 0);
    Ok(())
}

#[test]
fn recover_checkpoint_across_imported_page_sizes() -> Result<()> {
    for size in [512_u32, 1024, 2048, 4096, 8192, 16384, 32768, 65536] {
        let root = tempfile::tempdir()?;
        let path = root.path().join("ledger.db");
        let seed = rusqlite::Connection::open_in_memory()?;
        seed.pragma_update(None, "page_size", size)?;
        seed.execute("CREATE TABLE seed (id INTEGER PRIMARY KEY)", [])?;
        drop(block_on(Database::import_sqlite(
            &seed,
            root.path().join("source.db"),
        ))?);
        block_on(checkpoint_image(&path))?;
        let wal = fs::read(path.with_extension("db-wal"))?;
        assert_eq!(wal[8..12], size.to_be_bytes());
        let db = block_on(Database::open(&path))?;
        block_on(async {
            let conn = db.connect().await?;
            let row = conn
                .prepare("SELECT count(*) FROM ledger")
                .await?
                .query_row(())
                .await?;
            assert_eq!(row.get::<i64>(0)?, 2);
            Ok::<_, turso::Error>(())
        })?;
    }
    Ok(())
}

#[test]
fn reopen_after_log_truncate_before_wal_truncate() -> Result<()> {
    let root = tempfile::tempdir()?;
    let path = root.path().join("ledger.db");
    block_on(checkpoint_image(&path))?;
    let db = block_on(Database::open(&path))?;
    assert!(path.with_extension("db-wal").metadata()?.len() <= 32);
    assert!(path.with_extension("db-log").metadata()?.len() > 0);
    block_on(async {
        let conn = db.connect().await?;
        let row = conn
            .prepare(
                "SELECT count(*) FROM ledger WHERE (id=1 AND data=zeroblob(16384))
                 OR (id=2 AND data=x'ABCD')",
            )
            .await?
            .query_row(())
            .await?;
        assert_eq!(row.get::<i64>(0)?, 2);
        conn.execute("INSERT INTO ledger VALUES(3, x'EF')", ())
            .await?;
        drop((conn, db));
        let reopened = Database::open(&path).await?;
        let conn = reopened.connect().await?;
        let row = conn
            .prepare("SELECT count(*) FROM ledger")
            .await?
            .query_row(())
            .await?;
        assert_eq!(row.get::<i64>(0)?, 3);
        let row = conn
            .prepare("PRAGMA integrity_check")
            .await?
            .query_row(())
            .await?;
        assert_eq!(row.get::<String>(0)?, "ok");
        Ok(())
    })
}

#[test]
fn concurrent_openers_only_receive_normal_checkpoint_handles() -> Result<()> {
    let root = tempfile::tempdir()?;
    let path = root.path().join("ledger.db");
    block_on(checkpoint_image(&path))?;
    let ready = std::sync::Barrier::new(4);
    let handles = std::thread::scope(|scope| {
        let jobs: Vec<_> = (0..4)
            .map(|_| {
                scope.spawn(|| {
                    ready.wait();
                    block_on(Database::open(&path))
                })
            })
            .collect();
        jobs.into_iter()
            .map(|job| job.join().unwrap())
            .collect::<Result<Vec<_>, _>>()
    })?;
    block_on(async {
        for db in handles {
            let conn = db.connect().await?;
            // This pragma only compiles in Turso's experimental mode.
            assert!(conn
                .prepare("PRAGMA wal_checkpoint(PASSIVE)")
                .await
                .is_err());
            let row = conn
                .prepare("SELECT count(*) FROM ledger")
                .await?
                .query_row(())
                .await?;
            assert_eq!(row.get::<i64>(0)?, 2);
        }
        Ok(())
    })
}

#[test]
fn reject_ambiguous_checkpoint_files_without_rewriting_them() -> Result<()> {
    for case in [
        "missing",
        "short",
        "zeroed",
        "different",
        "linked-log",
        "linked-wal",
    ] {
        let root = tempfile::tempdir()?;
        let path = root.path().join("ledger.db");
        block_on(checkpoint_image(&path))?;
        let log = path.with_extension("db-log");
        let wal = path.with_extension("db-wal");
        match case {
            "missing" => fs::remove_file(&log)?,
            "short" => fs::write(&log, b"torn")?,
            "zeroed" => fs::write(&log, [0; 56])?,
            "linked-log" => fs::hard_link(&log, root.path().join("other.db-log"))?,
            "linked-wal" => fs::hard_link(&wal, root.path().join("other.db-wal"))?,
            "different" => {
                let mut data = fs::read(&path)?;
                *data.last_mut().unwrap() ^= 1;
                fs::write(&path, data)?;
            }
            _ => unreachable!(),
        }
        let snapshot = || [&path, &wal, &log].map(|f| fs::read(f).ok());
        let before = snapshot();
        for _ in 0..2 {
            assert!(block_on(Database::open(&path)).is_err(), "{case}");
            assert!(snapshot() == before, "modified {case} files");
        }
    }
    Ok(())
}
