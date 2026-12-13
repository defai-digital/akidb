#![cfg(feature = "turso-preview")]

use akidb_s::{is_contention, open, rusqlite, turso, Database, Error};
use anyhow::Result;
use futures_executor::block_on;
use std::{fs, thread};

const SETUP: &str = "CREATE TABLE accounts (id INTEGER PRIMARY KEY, balance INTEGER NOT NULL);
                      INSERT INTO accounts VALUES (1, 10), (2, 20);";
const ADD: &str = "UPDATE accounts SET balance=balance+?1 WHERE id=?2";

async fn number(db: &turso::Connection, sql: &str) -> turso::Result<i64> {
    db.prepare(sql).await?.query_row(()).await?.get(0)
}

#[test]
fn concurrent_creators_open_the_same_new_database() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let path = directory.path().join("shared.db");
    let ready = std::sync::Barrier::new(4);
    let handles = thread::scope(|scope| {
        let jobs: Vec<_> = (0..4)
            .map(|_| {
                scope.spawn(|| {
                    ready.wait();
                    block_on(Database::open(&path))
                })
            })
            .collect();
        jobs.into_iter()
            .map(|job| job.join().expect("initializer panicked"))
            .collect::<Result<Vec<_>, _>>()
    })?;
    block_on(async {
        handles[0].connect().await?.execute_batch(SETUP).await?;
        for handle in handles {
            let connection = handle.connect().await?;
            assert_eq!(
                number(&connection, "SELECT SUM(balance) FROM accounts").await?,
                30
            );
        }
        Ok(())
    })
}

#[test]
fn conflict_aborts_the_whole_batch_and_can_be_retried() -> Result<()> {
    block_on(async {
        let directory = tempfile::tempdir()?;
        let database = Database::open(directory.path().join("bank.db")).await?;
        let owner = database.connect().await?;
        owner.execute_batch(SETUP).await?;
        owner.execute("BEGIN CONCURRENT", ()).await?;
        owner.execute(ADD, (3, 1)).await?;
        let transfer = [(ADD, (-5, 2)), (ADD, (5, 1))];
        let error = database.write_batch(transfer, 0).await.unwrap_err();
        assert!(is_contention(&error), "{error:?}");
        let reader = database.connect().await?;
        assert_eq!(
            number(&reader, "SELECT SUM(balance) FROM accounts").await?,
            30
        );
        owner.execute("COMMIT", ()).await?;
        let results = database.write_batch(transfer, 2).await?;
        assert_eq!(results.len(), 2);
        assert_eq!(
            number(&reader, "SELECT balance FROM accounts WHERE id=1").await?,
            18
        );
        assert_eq!(
            number(&reader, "SELECT balance FROM accounts WHERE id=2").await?,
            15
        );
        Ok(())
    })
}

#[test]
fn foreign_keys_serialize_parent_delete_against_child_insert() -> Result<()> {
    block_on(async {
        let directory = tempfile::tempdir()?;
        let db = Database::open(directory.path().join("fk.db")).await?;
        db.connect()
            .await?
            .execute_batch(
                "CREATE TABLE parent (id INTEGER PRIMARY KEY);
             CREATE TABLE child (owner INTEGER, FOREIGN KEY(owner) REFERENCES parent(id));
             INSERT INTO parent VALUES (1);",
            )
            .await?;
        let mut first = db.connect().await?;
        let mut second = db.connect().await?;
        second.busy_timeout(std::time::Duration::ZERO)?;
        let delete = first.transaction().await?;
        delete.execute("DELETE FROM parent WHERE id=1", ()).await?;
        let insert = "INSERT INTO child VALUES (1)";
        match second.transaction().await {
            Ok(write) => {
                write.execute(insert, ()).await?;
                delete.commit().await?;
                write.commit().await?;
            }
            Err(error) => {
                assert!(is_contention(&error), "{error:?}");
                delete.commit().await?;
            }
        }
        assert_eq!(number(&first, "SELECT COUNT(*) FROM child").await?, 0);
        let error = db.write_batch([(insert, ())], 2).await.unwrap_err();
        assert!(!is_contention(&error));
        Ok(())
    })
}

#[test]
fn sqlite_import_refuses_orphans_and_duplicate_sequence_counters() -> Result<()> {
    block_on(async {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("import.db");
        let legacy = open(directory.path().join("legacy.db"))?;
        legacy.execute_batch(
            "PRAGMA foreign_keys=OFF;
             CREATE TABLE parent (id INTEGER PRIMARY KEY AUTOINCREMENT);
             CREATE TABLE child (owner INTEGER REFERENCES parent(id));
             INSERT INTO child VALUES (1);",
        )?;
        assert!(Database::import_sqlite(&legacy, &path).await.is_err());
        assert!(!path.exists());
        legacy.execute_batch(
            "INSERT INTO parent VALUES (1), (20);
             DELETE FROM parent WHERE id=20;
             INSERT INTO sqlite_sequence VALUES ('PARENT', 2);",
        )?;
        assert!(Database::import_sqlite(&legacy, &path).await.is_err());
        assert!(!path.exists());
        Ok(())
    })
}

#[test]
fn pending_retry_can_be_cancelled_or_resumed_without_partial_writes() -> Result<()> {
    use std::{
        future::Future,
        task::{Context, Waker},
    };
    block_on(async {
        let directory = tempfile::tempdir()?;
        let db = Database::open(directory.path().join("retry.db")).await?;
        let owner = db.connect().await?;
        owner.execute_batch(SETUP).await?;
        owner.execute("BEGIN CONCURRENT", ()).await?;
        owner.execute(ADD, (3, 1)).await?;
        let transfer = [(ADD, (-5, 2)), (ADD, (5, 1))];
        let mut cx = Context::from_waker(Waker::noop());
        let mut cancelled = Box::pin(db.write_batch(transfer, 10));
        assert!(cancelled.as_mut().poll(&mut cx).is_pending());
        drop(cancelled);
        let mut pending = Box::pin(db.write_batch(transfer, 10));
        assert!(pending.as_mut().poll(&mut cx).is_pending());
        owner.execute("COMMIT", ()).await?;
        assert_eq!(
            number(&owner, "SELECT balance FROM accounts WHERE id=2").await?,
            20
        );
        pending.await?;
        assert_eq!(
            number(&owner, "SELECT balance FROM accounts WHERE id=1").await?,
            18
        );
        assert_eq!(
            number(&owner, "SELECT balance FROM accounts WHERE id=2").await?,
            15
        );
        Ok(())
    })
}

#[test]
fn active_writer_does_not_leak_uncommitted_data_into_snapshots() -> Result<()> {
    block_on(async {
        let directory = tempfile::tempdir()?;
        let db = Database::open(directory.path().join("source.db")).await?;
        let writer = db.connect().await?;
        assert_eq!(number(&writer, "PRAGMA busy_timeout").await?, 5000);
        writer.execute_batch(SETUP).await?;
        writer.execute("BEGIN CONCURRENT", ()).await?;
        writer.execute(ADD, (200, 1)).await?;
        let native = directory.path().join("native.db");
        let stock = directory.path().join("snapshot.sqlite");
        db.backup(&native).await?;
        db.export_sqlite(&stock).await?;
        writer.execute("COMMIT", ()).await?;
        let sql = "SELECT SUM(balance) FROM accounts";
        assert_eq!(number(&writer, sql).await?, 230);
        let restored = Database::open(native).await?;
        assert_eq!(number(&restored.connect().await?, sql).await?, 30);
        assert_eq!(
            open(stock)?.query_row(sql, [], |row| row.get::<_, i64>(0))?,
            30
        );
        Ok(())
    })
}

#[test]
fn constraint_violations_and_transaction_controls_fail_atomically() -> Result<()> {
    block_on(async {
        let directory = tempfile::tempdir()?;
        let database = Database::open(directory.path().join("invariants.db")).await?;
        let connection = database.connect().await?;
        connection.execute_batch(SETUP).await?;
        connection
            .execute(
                "CREATE TABLE loans (owner INTEGER REFERENCES accounts(id))",
                (),
            )
            .await?;
        for invalid in [
            "INSERT INTO accounts VALUES (1, 200)",
            "INSERT INTO loans VALUES (9)",
            "/* do not end early */ COMMIT",
            "UPDATE missing_table SET amount = 2",
            "UPDATE accounts SET balance = 1; UPDATE missing_table SET amount = 2",
        ] {
            let error = database
                .write_batch([("UPDATE accounts SET balance = 0", ()), (invalid, ())], 3)
                .await
                .unwrap_err();
            assert!(!is_contention(&error), "{error:?}");
            assert_eq!(
                number(&connection, "SELECT SUM(balance) FROM accounts").await?,
                30
            );
        }
        Ok(())
    })
}

#[test]
fn concurrent_transfers_keep_every_committed_increment() -> Result<()> {
    run_transfers(false)
}

#[test]
fn transfers_keep_every_increment_when_foreign_keys_serialize_writers() -> Result<()> {
    run_transfers(true)
}

fn run_transfers(with_foreign_keys: bool) -> Result<()> {
    let directory = tempfile::tempdir()?;
    let path = directory.path().join("hot.db");
    let database = block_on(Database::open(&path))?;
    let owner = block_on(database.connect())?;
    block_on(owner.execute_batch(SETUP))?;
    if with_foreign_keys {
        block_on(owner.execute_batch(
            "CREATE TABLE loans (owner INTEGER REFERENCES accounts(id));
             INSERT INTO loans VALUES (1), (2);",
        ))?;
    }
    let start = std::sync::Barrier::new(4);
    thread::scope(|scope| -> Result<()> {
        let jobs: Vec<_> = (0..4)
            .map(|_| {
                scope.spawn(|| -> Result<()> {
                    start.wait();
                    block_on(async {
                        for _ in 0..25 {
                            database
                                .write_batch([(ADD, (1, 1)), (ADD, (-1, 2))], 40)
                                .await?;
                        }
                        Ok(())
                    })
                })
            })
            .collect();
        for job in jobs {
            job.join().expect("writer panicked")?;
        }
        Ok(())
    })?;
    drop((owner, database));
    let reopened = block_on(Database::open(path))?;
    let connection = block_on(reopened.connect())?;
    assert_eq!(
        block_on(number(
            &connection,
            "SELECT balance FROM accounts WHERE id=1"
        ))?,
        110
    );
    assert_eq!(
        block_on(number(
            &connection,
            "SELECT balance FROM accounts WHERE id=2"
        ))?,
        -80
    );
    Ok(())
}

#[test]
fn sqlite_round_trip_preserves_rows_indexes_and_header_pragmas() -> Result<()> {
    block_on(async {
        let directory = tempfile::tempdir()?;
        let folder = directory.path().join("O'Brien #讀取?");
        fs::create_dir(&folder)?;
        let initial = open(folder.join("original.db"))?;
        initial.execute_batch(
            "PRAGMA user_version = 37;
             PRAGMA application_id = 56;
             PRAGMA wal_autocheckpoint = 0;
             CREATE TABLE data (id INTEGER PRIMARY KEY, title TEXT UNIQUE, payload BLOB, price REAL);
             CREATE INDEX by_price ON data(price);
             INSERT INTO data VALUES (1, '生產', x'00ff', 1.5), (2, '東京', NULL, 3.25);",
        )?;
        let path = folder.join("converted.db");
        let database = Database::import_sqlite(&initial, &path).await?;
        let session = database.connect().await?;
        assert_eq!(number(&session, "PRAGMA synchronous").await?, 2);
        assert_eq!(number(&session, "PRAGMA foreign_keys").await?, 1);
        database
            .write_batch([("UPDATE data SET price = ?1 WHERE id = ?2", (8.5, 2))], 0)
            .await?;
        let native = folder.join("backup.db");
        let sqlite = folder.join("exchange ' #?.sqlite");
        database.backup(&native).await?;
        database.export_sqlite(&sqlite).await?;
        database.write_batch([("DELETE FROM data", ())], 0).await?;
        assert_eq!(number(&session, "SELECT COUNT(*) FROM data").await?, 0);
        assert!(database.backup(&native).await.is_err());
        assert!(database.export_sqlite(&sqlite).await.is_err());
        assert!(Database::import_sqlite(&initial, &path).await.is_err());
        let restored = Database::open(&native).await?;
        assert_eq!(
            number(&restored.connect().await?, "SELECT COUNT(*) FROM data").await?,
            2
        );
        let independent = directory.path().join("reopened.db");
        fs::copy(sqlite, &independent)?;
        assert_eq!(&fs::read(&independent)?[18..20], &[1, 1]);
        let stock = rusqlite::Connection::open(independent)?;
        let check = |db: &rusqlite::Connection, sql: &str| {
            db.query_row(sql, [], |row| row.get::<_, i64>(0))
        };
        assert_eq!(check(&stock, "PRAGMA user_version")?, 37);
        assert_eq!(check(&stock, "PRAGMA application_id")?, 56);
        assert_eq!(
            check(
                &stock,
                "SELECT COUNT(*) FROM data INDEXED BY by_price WHERE price > 8"
            )?,
            1
        );
        assert_eq!(
            check(
                &stock,
                "SELECT COUNT(*) FROM data WHERE title='生產' AND payload=x'00ff'"
            )?,
            1
        );
        assert_eq!(
            check(
                &stock,
                "SELECT COUNT(*) FROM data WHERE title='東京' AND payload IS NULL"
            )?,
            1
        );
        assert_eq!(
            check(&initial, "SELECT COUNT(*) FROM data WHERE price > 8")?,
            0
        );
        assert_eq!(check(&initial, "SELECT COUNT(*) FROM data")?, 2);
        assert!(stock
            .execute("INSERT INTO data (title) VALUES ('東京')", [])
            .is_err());
        Ok(())
    })
}

#[test]
fn unsupported_import_leaves_source_and_target_alone() -> Result<()> {
    block_on(async {
        let directory = tempfile::tempdir()?;
        let destination = directory.path().join("converted.db");
        let source = open(directory.path().join("legacy.db"))?;
        source.execute_batch(
            "CREATE TABLE lookup (key TEXT PRIMARY KEY) WITHOUT ROWID;
                              INSERT INTO lookup VALUES ('keep')",
        )?;
        assert!(matches!(
            Database::import_sqlite(&source, &destination).await,
            Err(Error::Unsupported(_))
        ));
        assert!(!destination.exists());
        let key: String = source.query_row("SELECT key FROM lookup", [], |row| row.get(0))?;
        assert_eq!(key, "keep");
        source.execute_batch(
            "DROP TABLE lookup;
            CREATE TABLE __turso_internal_mvcc_meta (k TEXT, v INTEGER NOT NULL);
            INSERT INTO __turso_internal_mvcc_meta VALUES ('keep', 42)",
        )?;
        assert!(matches!(
            Database::import_sqlite(&source, &destination).await,
            Err(Error::Unsupported(_))
        ));
        assert!(!destination.exists());
        Ok(())
    })
}

#[test]
fn export_keeps_deleted_autoincrement_ids_reserved() -> Result<()> {
    block_on(async {
        let directory = tempfile::tempdir()?;
        let db = Database::open(directory.path().join("source.db")).await?;
        db.connect()
            .await?
            .execute_batch(
                "CREATE TABLE Items (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT);
             INSERT INTO Items VALUES (7, 'keep'), (8, 'remove');
             DELETE FROM Items WHERE id = 8;",
            )
            .await?;
        let path = directory.path().join("stock.sqlite");
        db.export_sqlite(&path).await?;
        let stock = open(&path)?;
        stock.execute("INSERT INTO Items (v) VALUES ('next')", [])?;
        assert_eq!(stock.last_insert_rowid(), 9);
        let internal: i64 = stock.query_row(
            "SELECT COUNT(*) FROM sqlite_schema WHERE name GLOB '__turso_internal_*'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(internal, 0);
        let imported = Database::import_sqlite(&stock, directory.path().join("again.db")).await?;
        imported
            .write_batch([("INSERT INTO Items (v) VALUES ('again')", ())], 0)
            .await?;
        let session = imported.connect().await?;
        assert_eq!(
            number(&session, "SELECT id FROM Items WHERE v = 'again'").await?,
            10
        );
        Ok(())
    })
}

#[test]
fn sqlite_import_keeps_sequences_for_populated_and_empty_tables() -> Result<()> {
    block_on(async {
        let directory = tempfile::tempdir()?;
        let source = open(directory.path().join("source.db"))?;
        source.execute_batch(
            "CREATE TABLE Items (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT);
             CREATE TABLE empty (id INTEGER PRIMARY KEY AUTOINCREMENT);
             CREATE TABLE unused (id INTEGER PRIMARY KEY AUTOINCREMENT);
             INSERT INTO Items VALUES (1, 'first'), (6, 'remove');
             DELETE FROM Items WHERE id = 6;
             INSERT INTO empty VALUES (73);
             DELETE FROM empty;",
        )?;
        let db = Database::import_sqlite(&source, directory.path().join("imported.db")).await?;
        db.write_batch(
            [
                ("INSERT INTO Items (v) VALUES ('next')", ()),
                ("INSERT INTO empty DEFAULT VALUES", ()),
                ("INSERT INTO unused DEFAULT VALUES", ()),
            ],
            0,
        )
        .await?;
        let connection = db.connect().await?;
        assert_eq!(
            number(&connection, "SELECT id FROM Items WHERE v='next'").await?,
            7
        );
        assert_eq!(number(&connection, "SELECT id FROM empty").await?, 74);
        assert_eq!(number(&connection, "SELECT id FROM unused").await?, 1);
        Ok(())
    })
}
