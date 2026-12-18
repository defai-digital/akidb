use akidb_s::{is_contention, open, rusqlite, turso, Database, Error, Session};
use anyhow::Result;
use futures_executor::block_on;
use std::{fs, thread};

const SETUP: &str = "CREATE TABLE accounts (id INTEGER PRIMARY KEY, balance INTEGER NOT NULL);
                      INSERT INTO accounts VALUES (1, 10), (2, 20);";
const ADD: &str = "UPDATE accounts SET balance=balance+?1 WHERE id=?2";

async fn number(db: &Session, sql: &str) -> turso::Result<i64> {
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
        let mut owner = database.connect().await?;
        owner.execute_batch(SETUP).await?;
        let tx = owner.transaction().await?;
        tx.execute(ADD, (3, 1)).await?;
        let transfer = [(ADD, (-5, 2)), (ADD, (5, 1))];
        let error = database.write_batch(transfer, 0).await.unwrap_err();
        assert!(is_contention(&error), "{error:?}");
        let reader = database.connect().await?;
        assert_eq!(
            number(&reader, "SELECT SUM(balance) FROM accounts").await?,
            30
        );
        tx.commit().await?;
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
        task::{Context, Poll, Waker},
    };
    block_on(async {
        let directory = tempfile::tempdir()?;
        let db = Database::open(directory.path().join("retry.db")).await?;
        let mut owner = db.connect().await?;
        owner.execute_batch(SETUP).await?;
        let tx = owner.transaction().await?;
        tx.execute(ADD, (3, 1)).await?;
        let transfer = [(ADD, (-5, 2)), (ADD, (5, 1))];
        let mut cx = Context::from_waker(Waker::noop());
        let mut cancelled = Box::pin(db.write_batch(transfer, 10));
        assert!(cancelled.as_mut().poll(&mut cx).is_pending());
        drop(cancelled);
        // The retry is the final attempt and still needs both original inputs.
        // On a busy host the 100 microsecond retry delay can elapse inside this
        // one poll. The final attempt then runs while `tx` is still open and
        // reports the conflict. Try again until a poll stops in the delay.
        let mut pending = None;
        for _ in 0..100 {
            let mut candidate = Box::pin(db.write_batch(transfer, 1));
            match candidate.as_mut().poll(&mut cx) {
                Poll::Pending => {
                    pending = Some(candidate);
                    break;
                }
                Poll::Ready(Err(error)) if is_contention(&error) => {}
                Poll::Ready(result) => panic!("unexpected write_batch result: {result:?}"),
            }
        }
        let pending = pending.expect("write_batch did not stay pending in 100 attempts");
        tx.commit().await?;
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
fn scoped_transactions_finish_before_prepared_statements_can_be_reused() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("scoped.db");
        let db = Database::open(&path).await?;
        let observer = db.connect().await?;
        observer.execute_batch(SETUP).await?;
        let query = "SELECT balance FROM accounts WHERE id=1";
        let mut read = observer.prepare_cached(query).await?;
        assert!(observer.prepare("COMMIT").await.is_err());
        let aborted: turso::Result<()> = db
            .with_transaction(async |tx| {
                tx.execute(ADD, (-5, 1)).await?;
                assert_eq!(number(tx, query).await?, 5);
                assert!(tx.prepare("COMMIT").await.is_err());
                Err(turso::Error::Misuse("cancel transfer".into()))
            })
            .await;
        assert!(
            matches!(aborted, Err(turso::Error::Misuse(reason)) if reason == "cancel transfer")
        );
        assert_eq!(read.query_row(()).await?.get::<i64>(0)?, 10);

        let balance = db
            .with_transaction(async |tx| {
                tx.prepare_cached(ADD).await?.execute((-5, 1)).await?;
                tx.execute(ADD, (5, 2)).await?;
                number(tx, query).await
            })
            .await?;
        assert_eq!(balance, 5);
        assert_eq!(read.query_row(()).await?.get::<i64>(0)?, 5);
        drop(read);
        drop((observer, db));
        let reopened = Database::open(path).await?.connect().await?;
        assert_eq!(number(&reopened, query).await?, 5);
        assert_eq!(
            number(&reopened, "SELECT sum(balance) FROM accounts").await?,
            30
        );
        Ok(())
    })
}

#[test]
fn cancelling_a_scoped_transaction_releases_its_writer() -> Result<()> {
    use std::future::{pending, poll_fn};
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("cancel.db")).await?;
        let observer = db.connect().await?;
        observer.execute_batch(SETUP).await?;
        observer
            .execute("CREATE TABLE child(id REFERENCES accounts(id))", ())
            .await?;
        let updated = std::cell::Cell::new(false);
        let mut write = Box::pin(db.with_transaction(async |tx| {
            tx.execute(ADD, (100, 1)).await?;
            updated.set(true);
            pending::<turso::Result<()>>().await
        }));
        poll_fn(|cx| {
            assert!(std::future::Future::poll(write.as_mut(), cx).is_pending());
            if updated.get() {
                std::task::Poll::Ready(())
            } else {
                std::task::Poll::Pending
            }
        })
        .await;
        drop(write);
        db.write_batch([(ADD, (1, 1))], 0).await?;
        assert_eq!(
            number(&observer, "SELECT sum(balance) FROM accounts").await?,
            31
        );
        Ok(())
    })
}

#[test]
fn active_writer_does_not_leak_uncommitted_data_into_snapshots() -> Result<()> {
    block_on(async {
        let directory = tempfile::tempdir()?;
        let db = Database::open(directory.path().join("source.db")).await?;
        let mut writer = db.connect().await?;
        assert_eq!(number(&writer, "PRAGMA busy_timeout").await?, 5000);
        #[cfg(all(target_os = "macos", feature = "macos-fullfsync"))]
        assert_eq!(number(&writer, "PRAGMA fullfsync").await?, 1);
        writer.execute_batch(SETUP).await?;
        let tx = writer.transaction().await?;
        tx.execute(ADD, (200, 1)).await?;
        let native = directory.path().join("native.db");
        let stock = directory.path().join("snapshot.sqlite");
        db.backup(&native).await?;
        db.export_sqlite(&stock).await?;
        tx.commit().await?;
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
fn incomplete_or_ambiguous_bindings_never_commit_a_partial_batch() -> Result<()> {
    use turso::IntoParams;

    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("params.db")).await?;
        let conn = db.connect().await?;
        conn.execute_batch("CREATE TABLE t(v); INSERT INTO t VALUES(42)")
            .await?;
        for (sql, params) in [
            ("UPDATE t SET v=?1", ().into_params()?),
            ("UPDATE t SET v=?0", ().into_params()?),
            ("UPDATE t SET v=?18446744073709551615+?", ().into_params()?),
            ("UPDATE t SET v=?+?", [("?", 1)].into_params()?),
            ("UPDATE t SET v=?2", [3].into_params()?),
            ("UPDATE t SET v=? WHERE v=?", [3].into_params()?),
            ("UPDATE t SET v=?", [3, 4].into_params()?),
            ("UPDATE t SET v=:x+:y", [(":x", 1)].into_params()?),
            ("UPDATE t SET v=:x", [(":x", 1), (":x", 2)].into_params()?),
            ("UPDATE t SET v=:x", [(":X", 1)].into_params()?),
            ("UPDATE t SET v=?", [f64::NAN].into_params()?),
            ("UPDATE t SET v=@x", [("@x", f64::INFINITY)].into_params()?),
        ] {
            let error = db
                .write_batch([("UPDATE t SET v=0", ().into_params()?), (sql, params)], 2)
                .await
                .expect_err(sql);
            assert!(matches!(
                error,
                turso::Error::BatchStatementFailed { index: 1, .. }
            ));
            assert!(!is_contention(&error));
            assert_eq!(number(&conn, "SELECT v FROM t").await?, 42);
        }
        Ok(())
    })
}

#[test]
fn repeated_dml_rechecks_every_binding_and_rejects_changed_sql_before_writing() -> Result<()> {
    use turso::IntoParams;

    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("repeat.db")).await?;
        let session = db.connect().await?;
        session.execute("CREATE TABLE t(v)", ()).await?;
        let insert = "INSERT INTO t VALUES(:a+:a+?2)";
        for (sql, invalid) in [
            (insert, [1].into_params()?),
            (insert, [1.0, f64::NAN].into_params()?),
            (insert, [(":a", 2), ("?1", 3)].into_params()?),
            (insert, [(":a", 2.0), ("?2", f64::INFINITY)].into_params()?),
            ("INSERT INTO t VALUES(:a+:a+?3)", [1, 2].into_params()?),
            (
                "INSERT INTO t VALUES(:a+:a+?2); DELETE FROM t",
                [1, 2].into_params()?,
            ),
        ] {
            let error = db
                .write_batch(
                    [
                        (insert, [1, 2].into_params()?),
                        (insert, [("?2", 5), (":a", 4)].into_params()?),
                        (sql, invalid),
                    ],
                    0,
                )
                .await
                .unwrap_err();
            assert!(matches!(error,
                turso::Error::BatchStatementFailed {index: 2, results, ..} if results.is_empty()
            ));
        }
        assert_eq!(number(&session, "SELECT count(*) FROM t").await?, 0);
        db.write_batch(
            [
                (insert, [1, 2].into_params()?),
                (insert, [("?2", 5), (":a", 4)].into_params()?),
                (insert, [(":a", 6), ("?2", 7)].into_params()?),
            ],
            0,
        )
        .await?;
        assert_eq!(number(&session, "SELECT sum(v) FROM t").await?, 36);
        Ok(())
    })
}

#[test]
fn final_batch_attempt_preserves_blob_bytes_and_foreign_key_failure_results() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("payload.db");
        let db = Database::open(&path).await?;
        db.connect()
            .await?
            .execute_batch(
                "CREATE TABLE parent(id INTEGER PRIMARY KEY);
             INSERT INTO parent VALUES(1);
             CREATE TABLE child(owner INTEGER REFERENCES parent(id), payload BLOB);",
            )
            .await?;
        let insert = "INSERT INTO child VALUES(?1, ?2) RETURNING owner";
        let payload = vec![0xa5_u8; 128 * 1024];
        let error = db
            .write_batch(
                [
                    (insert, (1, payload.clone())),
                    (insert, (2, vec![2u8])),
                    (insert, (1, vec![3u8])),
                ],
                0,
            )
            .await
            .unwrap_err();
        let turso::Error::BatchStatementFailed { index, results, .. } = error else {
            panic!("unexpected batch error: {error:?}");
        };
        assert_eq!(index, 1);
        assert_eq!(results.len(), 3);
        assert_eq!(results[0].as_ref().unwrap().rows()[0].get::<i64>(0)?, 1);
        assert!(results[1..].iter().all(Option::is_none));
        assert_eq!(
            number(&db.connect().await?, "SELECT count(*) FROM child").await?,
            0
        );
        db.write_batch([(insert, (1, payload.clone()))], 0).await?;
        drop(db);
        let db = Database::open_existing(&path).await?;
        let row = db
            .connect()
            .await?
            .prepare("SELECT payload FROM child")
            .await?
            .query_row(())
            .await?;
        assert_eq!(row.get::<Vec<u8>>(0)?, payload);
        Ok(())
    })
}

#[test]
fn batch_parameters_follow_sql_numbering_and_preserve_explicit_nulls() -> Result<()> {
    use turso::{IntoParams, Value};

    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("bind.db")).await?;
        let conn = db.connect().await?;
        conn.execute("CREATE TABLE t(v, note)", ()).await?;
        let values = db
            .write_batch(
                [
                    (
                        "INSERT INTO t VALUES(?2+?1+?2+?, '?:x') /* ?9 */",
                        [1, 2, 3].into_params()?,
                    ),
                    (
                        "INSERT INTO t VALUES(:a+:a+$b, @s) -- ?99",
                        (("@s", "ok"), ("$b", 3), (":a", 4)).into_params()?,
                    ),
                    ("INSERT INTO t VALUES(?1, NULL)", [("?1", 7)].into_params()?),
                    (
                        "INSERT INTO t VALUES(?+?, 'anonymous')",
                        [("?2", 1), ("?1", 3)].into_params()?,
                    ),
                    (
                        "INSERT INTO t VALUES(?, 'NULL')",
                        [Value::Null].into_params()?,
                    ),
                ],
                0,
            )
            .await?;
        assert_eq!(values.len(), 5);
        assert_eq!(number(&conn, "SELECT sum(v) FROM t").await?, 30);
        assert_eq!(
            number(
                &conn,
                "SELECT count(*) FROM t WHERE v IS NULL AND note='NULL'"
            )
            .await?,
            1
        );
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
    let start = std::sync::Barrier::new(5);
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
        start.wait();
        let mut previous = 10;
        for n in 0..3 {
            let file = directory.path().join(format!("snapshot-{n}.sqlite"));
            block_on(database.export_sqlite(&file))?;
            let snapshot = rusqlite::Connection::open_with_flags(
                file,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )?;
            let (first, total): (i64, i64) = snapshot.query_row(
                "SELECT max(CASE WHEN id=1 THEN balance END), sum(balance) FROM accounts",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            assert_eq!(total, 30);
            assert!((previous..=110).contains(&first));
            previous = first;
        }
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
        // Windows forbids double quotes and '?' in filenames. A literal
        // "%3F" checks that the migration path is never decoded as a URI.
        let marker = if cfg!(windows) { "%3F" } else { "\"?" };
        let folder = directory.path().join(format!("O'Brien #讀取{marker}"));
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
        let sqlite = folder.join(format!("exchange ' #{marker}.sqlite"));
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

#[cfg(unix)]
#[test]
fn mvcc_rejects_link_aliases_that_would_use_a_different_log() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("live.db");
        let alias = dir.path().join("alias.db");
        let db = Database::open(&path).await?;
        db.connect().await?.execute_batch(SETUP).await?;
        for hard_link in [true, false] {
            if hard_link {
                fs::hard_link(&path, &alias)?;
            } else {
                std::os::unix::fs::symlink(&path, &alias)?;
            }
            assert!(matches!(
                Database::open(&alias).await,
                Err(Error::Unsupported(_))
            ));
            assert!(!dir.path().join("alias.db-log").exists());
            fs::remove_file(&alias)?;
        }
        assert_eq!(
            number(&db.connect().await?, "SELECT sum(balance) FROM accounts").await?,
            30
        );
        Ok(())
    })
}

#[test]
fn import_uses_the_larger_of_the_live_id_and_the_sequence() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let source = open(dir.path().join("sequence.sqlite"))?;
        source.execute_batch(
            "CREATE TABLE moved(id INTEGER PRIMARY KEY AUTOINCREMENT, rowid TEXT);
             INSERT INTO moved VALUES (1, 'shadow');
             UPDATE moved SET id=65;
             CREATE TABLE reset(id INTEGER PRIMARY KEY AUTOINCREMENT);
             INSERT INTO reset VALUES(19);
             DELETE FROM sqlite_sequence WHERE name='reset';",
        )?;
        let db = Database::import_sqlite(&source, dir.path().join("copy.db")).await?;
        for table in ["moved", "reset"] {
            let insert = format!("INSERT INTO {table} DEFAULT VALUES");
            source.execute(&insert, [])?;
            db.write_batch([(&insert, ())], 0).await?;
            let sql = format!("SELECT max(id) FROM {table}");
            assert_eq!(
                number(&db.connect().await?, &sql).await?,
                source.last_insert_rowid()
            );
        }
        Ok(())
    })
}

#[test]
fn import_preserves_counters_for_quoted_names_and_rejects_orphans() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let source = open(dir.path().join("quoted.sqlite"))?;
        source.execute_batch(
            r#"CREATE TABLE "Sam's List" (id INTEGER PRIMARY KEY AUTOINCREMENT);
               INSERT INTO "Sam's List" VALUES (42);
               DELETE FROM "Sam's List";"#,
        )?;
        let db = Database::import_sqlite(&source, dir.path().join("copy.db")).await?;
        let insert = r#"INSERT INTO "Sam's List" DEFAULT VALUES"#;
        db.write_batch([(insert, ())], 0).await?;
        assert_eq!(
            number(&db.connect().await?, r#"SELECT id FROM "Sam's List""#).await?,
            43
        );
        let out = dir.path().join("export.sqlite");
        db.export_sqlite(&out).await?;
        let exported = open(out)?;
        exported.execute(insert, [])?;
        assert_eq!(exported.last_insert_rowid(), 44);

        source.execute(
            "CREATE TABLE \"not.supported\"(id INTEGER PRIMARY KEY AUTOINCREMENT)",
            [],
        )?;
        let invalid = dir.path().join("dot.db");
        assert!(matches!(
            Database::import_sqlite(&source, &invalid).await,
            Err(Error::Unsupported(_))
        ));
        assert!(!invalid.exists());
        source.execute("DROP TABLE \"not.supported\"", [])?;

        source.execute("INSERT INTO sqlite_sequence VALUES('gone', 88)", [])?;
        let target = dir.path().join("orphan.db");
        assert!(matches!(
            Database::import_sqlite(&source, &target).await,
            Err(Error::Verification(_))
        ));
        assert!(!target.exists());
        Ok(())
    })
}

#[test]
fn deferred_constraints_and_conflict_actions_keep_batches_atomic() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("deferred.db")).await?;
        let session = db.connect().await?;
        session
            .execute_batch(
                "CREATE TABLE parent(id INTEGER PRIMARY KEY);
             CREATE TABLE child(owner INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
             INSERT INTO parent VALUES(1);",
            )
            .await?;
        let insert = "INSERT INTO child VALUES(8)";
        let mut prepared = session.prepare("SELECT count(*) FROM child").await?;
        let result = db
            .with_transaction(async |tx| {
                tx.execute(insert, ()).await?;
                assert_eq!(number(tx, "SELECT count(*) FROM child").await?, 1);
                Ok(())
            })
            .await;
        assert!(matches!(result, Err(turso::Error::Constraint(_))));
        assert_eq!(prepared.query_row(()).await?.get::<i64>(0)?, 0);
        for bad in [
            insert,
            "INSERT OR ROLLBACK INTO parent VALUES(1)",
            "INSERT OR FAIL INTO parent VALUES(3),(1)",
        ] {
            let error = db
                .write_batch([("INSERT INTO parent VALUES(2)", ()), (bad, ())], 2)
                .await
                .unwrap_err();
            assert!(!is_contention(&error));
            assert_eq!(number(&session, "SELECT count(*) FROM parent").await?, 1);
            assert_eq!(number(&session, "SELECT count(*) FROM child").await?, 0);
        }
        let results = db
            .write_batch(
                [
                    (insert, ()),
                    ("INSERT INTO parent VALUES(8) RETURNING id", ()),
                ],
                0,
            )
            .await?;
        assert_eq!(results[1].rows()[0].get::<i64>(0)?, 8);
        assert_eq!(number(&session, "SELECT owner FROM child").await?, 8);
        Ok(())
    })
}

#[cfg(windows)]
#[test]
fn windows_mvcc_staging_can_exceed_the_legacy_path_limit() -> Result<()> {
    use std::os::windows::ffi::OsStrExt;

    block_on(async {
        let dir = tempfile::tempdir()?;
        let mut folder = dir.path().to_path_buf();
        // A short database name fits here, but the private snapshot and
        // its journals cross the 260 UTF-16 unit limit of legacy Win32 paths.
        while folder.as_os_str().encode_wide().count() < 236 {
            folder.push("ledger");
        }
        fs::create_dir_all(&folder)?;
        let db = Database::open(folder.join("live.db")).await?;
        db.connect().await?.execute_batch(SETUP).await?;
        let snapshot = folder.join("copy.db");
        db.backup(&snapshot).await?;
        let restored = Database::open(snapshot).await?;
        let sqlite = folder.join("out.sqlite");
        restored.export_sqlite(&sqlite).await?;
        let sum: i64 =
            open(sqlite)?.query_row("SELECT sum(balance) FROM accounts", [], |row| row.get(0))?;
        assert_eq!(sum, 30);
        Ok(())
    })
}

#[cfg(windows)]
#[test]
fn windows_mvcc_publishes_to_long_destination_paths() -> Result<()> {
    use std::os::windows::ffi::OsStrExt;

    block_on(async {
        let dir = tempfile::tempdir()?;
        let mut folder = dir.path().to_path_buf();
        // The caller's destination itself exceeds MAX_PATH, including
        // when the application has no long-path manifest.
        while folder.as_os_str().encode_wide().count() < 276 {
            folder.push("ledger");
        }
        fs::create_dir_all(&folder)?;
        let source = open(dir.path().join("source.sqlite"))?;
        source.execute_batch(SETUP)?;
        akidb_s::backup(&source, folder.join("stock.sqlite"))?;
        let db = Database::open(folder.join("new.db")).await?;
        db.connect().await?.execute_batch(SETUP).await?;
        db.backup(folder.join("copy.db")).await?;
        db.export_sqlite(folder.join("out.sqlite")).await?;
        drop(Database::import_sqlite(&source, folder.join("import.db")).await?);
        const SUM: &str = "SELECT sum(balance) FROM accounts";
        for name in ["copy.db", "import.db"] {
            let session = Database::open(folder.join(name)).await?.connect().await?;
            assert_eq!(number(&session, SUM).await?, 30);
        }
        for name in ["stock.sqlite", "out.sqlite"] {
            let sum: i64 = open(folder.join(name))?.query_row(SUM, [], |r| r.get(0))?;
            assert_eq!(sum, 30);
        }
        assert!(db.backup(folder.join("copy.db")).await.is_err());
        Ok(())
    })
}

#[cfg(windows)]
#[test]
fn windows_mvcc_short_names_do_not_create_a_second_wal() -> Result<()> {
    use std::{os::windows::ffi::OsStrExt, path::PathBuf};
    use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;

    let dir = tempfile::tempdir()?;
    let path = dir.path().join("long ledger name.db");
    let db = block_on(Database::open(&path))?;
    let owner = block_on(db.connect())?;
    block_on(owner.execute_batch(SETUP))?;
    drop((owner, db));

    let long: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut buffer = vec![0; 32768];
    // SAFETY: long is NUL-terminated and buffer holds the supplied number of UTF-16 units.
    let len = unsafe { GetShortPathNameW(long.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32) }
        as usize;
    if len == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    assert!(len < buffer.len());
    let short = PathBuf::from(String::from_utf16(&buffer[..len])?).with_extension("db");
    assert_eq!(short.canonicalize()?, path.canonicalize()?);
    let reopened = block_on(Database::open(&short))?;
    block_on(reopened.write_batch([(ADD, (3, 1))], 0))?;
    // On volumes with 8.3 name creation disabled, the leaf is unchanged.
    if short.file_name() != path.file_name() {
        assert!(!short.with_extension("db-wal").try_exists()?);
        assert!(!short.with_extension("db-log").try_exists()?);
    }
    drop(reopened);
    let db = block_on(Database::open(path))?;
    let connection = block_on(db.connect())?;
    assert_eq!(
        block_on(number(&connection, "SELECT sum(balance) FROM accounts"))?,
        33
    );
    Ok(())
}

#[cfg(windows)]
#[test]
fn windows_mvcc_rejects_existing_aliases_before_opening_the_engine() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("live.db");
        let db = Database::open(&path).await?;
        db.connect().await?.execute_batch(SETUP).await?;
        drop(db);

        // Point the device namespace at our own existing, valid MVCC file.
        // Newly created paths are checked separately during publication.
        let absolute = path.canonicalize()?;
        let device = absolute.to_str().unwrap().replacen(r"\\?\", r"\\.\", 1);
        assert_eq!(fs::read(&device)?, fs::read(&path)?);
        assert!(matches!(
            Database::open(device).await,
            Err(Error::Unsupported(_))
        ));

        let alias = dir.path().join("alias.db");
        fs::hard_link(&path, &alias)?;
        for name in [&alias, &path] {
            assert!(matches!(
                Database::open(name).await,
                Err(Error::Unsupported(_))
            ));
        }
        assert!(!dir.path().join("alias.db-log").exists());
        fs::remove_file(alias)?;
        let db = Database::open(path).await?;
        assert_eq!(
            number(&db.connect().await?, "SELECT sum(balance) FROM accounts").await?,
            30
        );
        Ok(())
    })
}

#[cfg(any(target_os = "macos", windows))]
#[test]
fn mvcc_path_aliases_see_the_same_commits_when_the_volume_equates_them() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("Café.db");
        let original = Database::open(&path).await?;
        original.connect().await?.execute_batch(SETUP).await?;
        let mut expected = 30;
        for alias in ["café.db", "Cafe\u{301}.db"] {
            let file = dir.path().join(alias);
            let same_file = file.try_exists()?;
            let db = Database::open(&file).await?;
            if same_file {
                db.write_batch([(ADD, (3, 1))], 0).await?;
                expected += 3;
                for handle in [&original, &db] {
                    let total = number(
                        &handle.connect().await?,
                        "SELECT sum(balance) FROM accounts",
                    )
                    .await?;
                    assert_eq!(total, expected);
                }
            } else {
                assert_eq!(
                    number(
                        &db.connect().await?,
                        "SELECT count(*) FROM sqlite_schema WHERE name='accounts'"
                    )
                    .await?,
                    0
                );
            }
        }
        Ok(())
    })
}
