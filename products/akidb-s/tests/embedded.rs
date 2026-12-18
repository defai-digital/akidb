use akidb_s::{backup, open, rusqlite, BackupError};
use anyhow::Result;

#[test]
fn sqlite_reopens_existing_files_and_enforces_connection_settings() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let path = directory.path().join("legacy 資料 #1.db");
    let legacy = rusqlite::Connection::open(&path)?;
    legacy.execute_batch(
        "CREATE TABLE parent (id INTEGER PRIMARY KEY);
         CREATE TABLE child (parent_id INTEGER REFERENCES parent(id));
         INSERT INTO parent VALUES (1);",
    )?;
    legacy.close().map_err(|(_, error)| error)?;
    let connection = open(path)?;
    let mode: String = connection.query_row("PRAGMA journal_mode", [], |row| row.get(0))?;
    let synchronous: i64 = connection.query_row("PRAGMA synchronous", [], |row| row.get(0))?;
    let timeout: i64 = connection.query_row("PRAGMA busy_timeout", [], |row| row.get(0))?;
    assert_eq!(mode, "wal");
    assert_eq!(synchronous, 2);
    #[cfg(all(target_os = "macos", feature = "macos-fullfsync"))]
    assert_eq!(
        connection.query_row("PRAGMA fullfsync", [], |row| row.get::<_, i64>(0))?,
        1
    );
    assert_eq!(timeout, 5000);
    connection.execute("INSERT INTO child VALUES (1)", [])?;
    let error = connection
        .execute("INSERT INTO child VALUES (2)", [])
        .unwrap_err();
    assert!(matches!(
        error,
        rusqlite::Error::SqliteFailure(code, _)
            if code.code == rusqlite::ErrorCode::ConstraintViolation
    ));
    Ok(())
}

#[test]
fn online_backup_preserves_the_snapshot_and_existing_destination() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let mut source = open(directory.path().join("source.db"))?;
    let destination = directory.path().join("snapshot.db");
    source.execute_batch(
        "CREATE TABLE items (id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1)",
    )?;

    {
        let write = source.transaction()?;
        write.execute("INSERT INTO items VALUES (2)", [])?;
        assert!(matches!(
            backup(&write, &destination),
            Err(BackupError::Busy)
        ));
        assert!(!destination.exists());
    }
    backup(&source, &destination)?;
    source.execute("INSERT INTO items VALUES (3)", [])?;
    assert!(matches!(
        backup(&source, &destination),
        Err(BackupError::Io(error)) if error.kind() == std::io::ErrorKind::AlreadyExists
    ));
    let copy = directory.path().join("standalone.db");
    std::fs::copy(&destination, &copy)?;
    assert_eq!(&std::fs::read(&copy)?[18..20], &[1, 1]);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&destination)?.permissions().mode() & 0o777,
            0o600
        );
    }
    let restored = open(copy)?;
    let total: i64 = restored.query_row("SELECT SUM(id) FROM items", [], |row| row.get(0))?;
    assert_eq!(total, 1);
    Ok(())
}

#[test]
fn backup_rejects_active_read_snapshots_and_orphaned_journals() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let mut source = open(directory.path().join("source.db"))?;
    source.execute_batch("CREATE TABLE items (id INTEGER PRIMARY KEY)")?;
    let destination = directory.path().join("snapshot.db");
    let read = source.transaction()?;
    read.query_row("SELECT COUNT(*) FROM items", [], |_| Ok(()))?;
    assert!(matches!(
        backup(&read, &destination),
        Err(BackupError::Busy)
    ));
    read.rollback()?;
    {
        let mut statement = source.prepare("SELECT 1 UNION ALL SELECT 2")?;
        let mut rows = statement.query([])?;
        assert!(rows.next()?.is_some());
        assert!(matches!(
            backup(&source, &destination),
            Err(BackupError::Busy)
        ));
        assert!(!destination.exists());
    }
    for suffix in ["-wal", "-shm", "-journal", "-log"] {
        let journal = directory.path().join(format!("snapshot.db{suffix}"));
        std::fs::write(&journal, b"other database")?;
        assert!(backup(&source, &destination).is_err());
        assert!(!destination.exists());
        assert_eq!(std::fs::read(&journal)?, b"other database");
        std::fs::remove_file(journal)?;
    }
    Ok(())
}

#[test]
fn competing_backups_can_publish_only_one_file() -> Result<()> {
    use std::{sync::Barrier, thread};

    let directory = tempfile::tempdir()?;
    let destination = directory.path().join("snapshot.db");
    let sources = [1, 2].map(|number| {
        let db = open(directory.path().join(format!("source-{number}.db"))).unwrap();
        db.execute("CREATE TABLE payload (value INTEGER)", [])
            .unwrap();
        db.execute("INSERT INTO payload VALUES (?1)", [number])
            .unwrap();
        db
    });
    let ready = Barrier::new(2);
    let results = thread::scope(|scope| {
        let jobs = sources.map(|db| {
            let (ready, destination) = (&ready, &destination);
            scope.spawn(move || {
                ready.wait();
                backup(&db, destination)
            })
        });
        jobs.map(|job| job.join().expect("backup worker panicked"))
    });
    let winner = match &results {
        [Ok(()), Err(BackupError::Io(error))]
            if error.kind() == std::io::ErrorKind::AlreadyExists =>
        {
            1
        }
        [Err(BackupError::Io(error)), Ok(())]
            if error.kind() == std::io::ErrorKind::AlreadyExists =>
        {
            2
        }
        _ => panic!("expected exactly one published copy, got {results:?}"),
    };
    let value: i64 =
        open(destination)?.query_row("SELECT value FROM payload", [], |row| row.get(0))?;
    assert_eq!(value, winner);
    Ok(())
}

#[cfg(feature = "mvcc")]
#[test]
fn opening_a_stock_sqlite_file_as_mvcc_preserves_its_format() -> Result<()> {
    let directory = tempfile::tempdir()?;
    for mode in ["delete", "wal"] {
        let path = directory.path().join(format!("{mode}.db"));
        let stock = rusqlite::Connection::open(&path)?;
        stock.pragma_update(None, "journal_mode", mode)?;
        stock.execute_batch(
            "CREATE TABLE legacy (id INTEGER PRIMARY KEY); INSERT INTO legacy VALUES (42)",
        )?;
        drop(stock);
        let before = std::fs::read(&path)?;
        assert!(futures_executor::block_on(akidb_s::Database::open(&path)).is_err());
        assert_eq!(std::fs::read(&path)?, before);
        assert!(futures_executor::block_on(akidb_s::Database::open_existing(&path)).is_err());
        assert_eq!(std::fs::read(&path)?, before);
        assert!(!directory.path().join(format!("{mode}.db-log")).exists());
        // The original is still readable by its own engine.
        let stock = rusqlite::Connection::open(&path)?;
        assert_eq!(
            stock.query_row("SELECT id FROM legacy", [], |r| r.get::<_, i64>(0))?,
            42
        );
    }
    Ok(())
}

#[test]
fn sqlite_task_claim_commits_one_revision_and_audit_record() -> Result<()> {
    use std::{sync::Barrier, thread};

    let dir = tempfile::tempdir()?;
    let path = dir.path().join("tasks.sqlite");
    open(&path)?.execute_batch(
        "CREATE TABLE task(id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, owner INTEGER);
         CREATE TABLE audit(task_id INTEGER REFERENCES task(id), revision INTEGER, owner INTEGER,
                            UNIQUE(task_id, revision));
         INSERT INTO task VALUES(1, 0, NULL);",
    )?;
    let start = Barrier::new(8);
    let owners = thread::scope(|scope| -> Result<Vec<i64>> {
        let workers: Vec<_> = (1..=8_i64)
            .map(|owner| {
                let (path, start) = (&path, &start);
                scope.spawn(move || -> Result<Option<i64>> {
                    start.wait();
                    let mut connection = akidb_s::open_existing(path)?;
                    let tx = connection.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
                    let claimed = tx.execute(
                        "UPDATE task SET owner=?1, revision=revision+1 WHERE id=1 AND revision=0 AND owner IS NULL",
                        [owner],
                    )?;
                    if claimed == 1 {
                        tx.execute("INSERT INTO audit VALUES(1, 1, ?1)", [owner])?;
                    }
                    tx.commit()?;
                    Ok((claimed == 1).then_some(owner))
                })
            })
            .collect();
        let claims = workers
            .into_iter()
            .map(|worker| worker.join().expect("claim worker panicked"))
            .collect::<Result<Vec<_>>>()?;
        Ok(claims.into_iter().flatten().collect())
    })?;
    assert_eq!(owners.len(), 1);
    let store = akidb_s::open_existing(path)?;
    assert_eq!(
        store.query_row("SELECT revision, owner FROM task WHERE id=1", [], |r| Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, i64>(1)?
        )))?,
        (1, owners[0])
    );
    assert_eq!(
        store.query_row(
            "SELECT count(*) FROM audit WHERE task_id=1 AND revision=1 AND owner=?1",
            [owners[0]],
            |r| r.get::<_, i64>(0)
        )?,
        1
    );
    assert_eq!(
        store.query_row("SELECT count(*) FROM audit", [], |r| r.get::<_, i64>(0))?,
        1
    );
    Ok(())
}

#[cfg(feature = "mvcc")]
#[test]
fn turso_native_transaction_guards_allow_disjoint_writes() -> Result<()> {
    use akidb_s::Database;

    futures_executor::block_on(async {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("turso.db");
        let database = Database::open(&path).await?;
        let mut first = database.connect().await?;
        let mut second = database.connect().await?;
        first
            .execute(
                "CREATE TABLE items (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)",
                (),
            )
            .await?;
        first
            .execute("INSERT INTO items VALUES (1, 0), (2, 0)", ())
            .await?;
        let first_write = first.transaction().await?;
        let second_write = second.transaction().await?;
        first_write
            .execute("UPDATE items SET value = 10 WHERE id = 1", ())
            .await?;
        second_write
            .execute("UPDATE items SET value = 20 WHERE id = 2", ())
            .await?;
        first_write.commit().await?;
        second_write.commit().await?;
        let row = first
            .prepare("SELECT SUM(value) FROM items")
            .await?
            .query_row(())
            .await?;
        assert_eq!(row.get::<i64>(0)?, 30);
        Ok(())
    })
}

#[cfg(any(unix, windows))]
#[test]
fn sqlite_rejects_hard_links_that_would_use_a_different_wal() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("live.db");
    let alias = dir.path().join("alias.db");
    let source = open(&path)?;
    source.execute_batch("CREATE TABLE t(v); INSERT INTO t VALUES(245)")?;
    std::fs::hard_link(&path, &alias)?;
    assert!(matches!(open(&alias), Err(rusqlite::Error::InvalidPath(_))));
    assert!(matches!(open(&path), Err(rusqlite::Error::InvalidPath(_))));
    assert!(!dir.path().join("alias.db-wal").exists());
    drop(source);
    std::fs::remove_file(alias)?;
    assert_eq!(
        open(path)?.query_row("SELECT v FROM t", [], |r| r.get::<_, i64>(0))?,
        245
    );
    Ok(())
}

#[cfg(feature = "mvcc")]
#[test]
fn stock_open_refuses_mvcc_without_changing_it() -> Result<()> {
    futures_executor::block_on(async {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("live.db");
        let live = akidb_s::Database::open(&path).await?;
        let connection = live.connect().await?;
        connection
            .execute_batch("CREATE TABLE t(v); INSERT INTO t VALUES(245)")
            .await?;
        let before = std::fs::read(&path)?;
        assert!(open(&path).is_err());
        assert_eq!(std::fs::read(&path)?, before);
        let row = connection
            .prepare("SELECT v FROM t")
            .await?
            .query_row(())
            .await?;
        assert_eq!(row.get::<i64>(0)?, 245);
        Ok(())
    })
}

#[test]
fn sqlite_paths_never_follow_uri_options_or_target_another_file() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let target = dir.path().join("unintended.sqlite");
    let uri = format!("file:{}?mode=rwc", target.display());
    for invalid in ["", ":memory:", &uri] {
        assert!(matches!(
            open(invalid),
            Err(rusqlite::Error::InvalidPath(_))
        ));
    }
    assert!(!target.exists());
    let literal = if cfg!(windows) {
        "literal 模式=ro #1.db"
    } else {
        "literal?mode=ro #1.db"
    };
    let db = open(dir.path().join(literal))?;
    db.execute("CREATE TABLE t(v)", [])?;
    assert!(dir.path().join(literal).is_file());
    for invalid in ["", ":memory:", &uri] {
        assert!(matches!(
            backup(&db, invalid),
            Err(BackupError::Unsupported(_))
        ));
    }
    Ok(())
}

#[cfg(windows)]
#[test]
fn windows_sqlite_reuses_the_same_wal_through_path_variants() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let path = directory.path().join("帳本 #1.sqlite");
    let writer = open(&path)?;
    writer.execute_batch("CREATE TABLE t(v); INSERT INTO t VALUES(42)")?;
    let canonical = path.canonicalize()?;
    let alias = directory.path().join("帳本 #1.SQLITE");
    assert_eq!(alias.canonicalize()?, canonical);
    let reader = open(alias)?;
    assert_eq!(
        reader.query_row("SELECT v FROM t", [], |r| r.get::<_, i64>(0))?,
        42
    );
    let output = directory.path().join("備份 #1.sqlite");
    backup(&reader, &output)?;
    assert!(matches!(
        backup(&reader, output.canonicalize()?),
        Err(BackupError::Io(error)) if error.kind() == std::io::ErrorKind::AlreadyExists
    ));
    assert_eq!(
        open(output)?.query_row("SELECT v FROM t", [], |r| r.get::<_, i64>(0))?,
        42
    );
    Ok(())
}

#[cfg(windows)]
#[test]
fn windows_sqlite_refuses_alternate_streams_and_device_paths() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let path = directory.path().join("ledger.sqlite");
    let writer = open(&path)?;
    writer.execute_batch("CREATE TABLE t(v); INSERT INTO t VALUES(42)")?;
    for invalid in [
        directory.path().join("ledger.sqlite:other"),
        std::path::PathBuf::from(r"\\.\pipe\akidb"),
        std::path::PathBuf::from(r"\\?\UNC\localhost\share\ledger.db"),
    ] {
        assert!(matches!(
            open(&invalid),
            Err(rusqlite::Error::InvalidPath(_))
        ));
        assert!(matches!(
            backup(&writer, invalid),
            Err(BackupError::Unsupported(_))
        ));
    }
    assert_eq!(
        open(path)?.query_row("SELECT v FROM t", [], |r| r.get::<_, i64>(0))?,
        42
    );
    Ok(())
}

#[test]
fn opening_a_missing_database_preserves_orphaned_journals() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("missing.db");
    for suffix in ["-wal", "-journal", "-log", "-shm"] {
        let sidecar = dir.path().join(format!("missing.db{suffix}"));
        std::fs::write(&sidecar, b"recover me")?;
        assert!(open(&path).is_err(), "opened despite {suffix}");
        #[cfg(feature = "mvcc")]
        assert!(futures_executor::block_on(akidb_s::Database::open(&path)).is_err());
        assert!(!path.exists());
        assert_eq!(std::fs::read(&sidecar)?, b"recover me");
        std::fs::remove_file(sidecar)?;
    }
    Ok(())
}

#[test]
fn empty_database_cannot_discard_recoverable_journals() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("empty.db");
    std::fs::write(&path, [])?;
    #[cfg(unix)]
    let alias = dir.path().join("alias.db");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&path, &alias)?;
    #[cfg(feature = "mvcc")]
    {
        // The native API requires a fresh name and cannot replace even
        // a zero-byte placeholder owned by the application.
        assert!(futures_executor::block_on(akidb_s::Database::open(&path)).is_err());
        assert_eq!(std::fs::metadata(&path)?.len(), 0);
    }
    for suffix in ["-wal", "-journal", "-log", "-shm"] {
        let journal = dir.path().join(format!("empty.db{suffix}"));
        std::fs::write(&journal, b"recover me")?;
        assert!(open(&path).is_err(), "opened despite {suffix}");
        #[cfg(unix)]
        assert!(open(&alias).is_err(), "opened via symlink despite {suffix}");
        #[cfg(feature = "mvcc")]
        assert!(futures_executor::block_on(akidb_s::Database::open(&path)).is_err());
        assert_eq!(std::fs::metadata(&path)?.len(), 0);
        assert_eq!(std::fs::read(&journal)?, b"recover me");
        std::fs::remove_file(journal)?;
    }
    open(&path)?.execute("CREATE TABLE t(v)", [])?;
    Ok(())
}

#[test]
fn opening_a_truncated_main_file_never_reinitializes_it() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("truncated.db");
    for bytes in [&b"S"[..], b"SQLite format 3\0", &[0xff; 511]] {
        std::fs::write(&path, bytes)?;
        assert!(open(&path).is_err());
        #[cfg(feature = "mvcc")]
        assert!(futures_executor::block_on(akidb_s::Database::open(&path)).is_err());
        assert_eq!(std::fs::read(&path)?, bytes);
        assert_eq!(dir.path().read_dir()?.count(), 1);
    }
    Ok(())
}

#[test]
fn simultaneous_first_sqlite_writers_share_one_database() -> Result<()> {
    let dir = tempfile::tempdir()?;
    // On Windows a creator can race the two path lookups before initialization.
    // Exercise that window repeatedly with fresh filenames.
    let missing = if cfg!(windows) { 16 } else { 1 };
    let cases = std::iter::repeat_n(false, missing).chain([true]);
    for (index, precreated) in cases.enumerate() {
        let path = dir.path().join(format!("race-{index}-{precreated}.db"));
        if precreated {
            std::fs::write(&path, [])?;
        }
        let start = std::sync::Barrier::new(8);
        std::thread::scope(|scope| -> Result<()> {
            let jobs: Vec<_> = (0..8)
                .map(|id| {
                    let (path, start) = (&path, &start);
                    scope.spawn(move || -> rusqlite::Result<()> {
                        start.wait();
                        let connection = open(path)?;
                        connection
                            .execute("CREATE TABLE IF NOT EXISTS t(id INTEGER PRIMARY KEY)", [])?;
                        connection.execute("INSERT INTO t VALUES(?1)", [id])?;
                        Ok(())
                    })
                })
                .collect();
            for job in jobs {
                job.join().expect("SQLite writer panicked")?;
            }
            Ok(())
        })?;
        assert_eq!(
            open(path)?.query_row("SELECT count(*) FROM t", [], |row| row.get::<_, i64>(0))?,
            8
        );
    }
    Ok(())
}

#[test]
fn sqlite_wal_transition_waits_for_a_legacy_writer() -> Result<()> {
    use std::sync::mpsc;

    let dir = tempfile::tempdir()?;
    let path = dir.path().join("transition.db");
    let legacy = rusqlite::Connection::open(&path)?;
    legacy.execute_batch("CREATE TABLE t(v); BEGIN IMMEDIATE; INSERT INTO t VALUES(42)")?;
    let (started, running) = mpsc::channel();
    let (finished, done) = mpsc::channel();
    let opened = std::thread::scope(|scope| -> Result<_> {
        let waiter = scope.spawn(|| {
            started.send(()).unwrap();
            let result = open(&path);
            finished.send(()).unwrap();
            result
        });
        running.recv()?;
        // Let the waiter enter open and block on the legacy writer's lock.
        std::thread::sleep(std::time::Duration::from_millis(100));
        match done.try_recv() {
            Err(mpsc::TryRecvError::Empty) => {}
            Ok(()) => panic!("opener finished before the legacy writer committed"),
            Err(mpsc::TryRecvError::Disconnected) => {
                panic!("opener panicked before the legacy writer committed")
            }
        }
        legacy.execute_batch("COMMIT")?;
        Ok(waiter.join().expect("SQLite opener panicked")?)
    })?;
    assert_eq!(
        opened.query_row("SELECT v FROM t", [], |r| r.get::<_, i64>(0))?,
        42
    );
    assert_eq!(
        opened.query_row("PRAGMA busy_timeout", [], |r| r.get::<_, i64>(0))?,
        5000
    );
    Ok(())
}

#[cfg(target_os = "macos")]
#[test]
fn macos_sqlite_symlink_uses_the_real_wal() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("real.db");
    open(&path)?.execute("CREATE TABLE t(v)", [])?;
    let alias = dir.path().join("alias.db");
    std::os::unix::fs::symlink(&path, &alias)?;
    let writer = open(alias)?;
    writer.execute("INSERT INTO t VALUES(42)", [])?;
    assert!(dir.path().join("real.db-wal").is_file());
    assert!(!dir.path().join("alias.db-wal").exists());
    assert_eq!(
        open(path)?.query_row("SELECT v FROM t", [], |r| r.get::<_, i64>(0))?,
        42
    );
    Ok(())
}
