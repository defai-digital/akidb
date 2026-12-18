use akidb_s::{is_contention, turso, turso::transaction::TransactionBehavior, Database};
use anyhow::Result;
use futures_executor::block_on;
use std::time::Duration;

const PARENT: &str = "CREATE TABLE parent(id INTEGER PRIMARY KEY); INSERT INTO parent VALUES(1);";
const CHILD: &str = "CREATE TABLE child(owner INTEGER REFERENCES parent(id));";

#[test]
fn beta_module_uses_the_same_public_database_and_driver_types() -> Result<()> {
    use akidb_s::turso_preview as legacy;

    block_on(async {
        let dir = tempfile::tempdir()?;
        let db: akidb_s::mvcc::Database =
            legacy::Database::open(dir.path().join("beta.db")).await?;
        let current: Database = db.clone();
        let legacy_session: legacy::turso::Result<akidb_s::Session> = db.connect().await;
        legacy_session?.execute_batch(PARENT).await?;
        let session = current.connect().await?;
        let row: turso::Row = session
            .prepare("SELECT id FROM parent")
            .await?
            .query_row(())
            .await?;
        assert_eq!(row.get::<i64>(0)?, 1);
        assert!(legacy::is_contention(&turso::Error::Busy("retry".into())));
        Ok(())
    })
}

#[test]
fn existing_sessions_pick_up_the_first_foreign_key_at_transaction_start() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("migration.db")).await?;
        let mut a = db.connect().await?;
        a.execute_batch(PARENT).await?;
        let mut b = db.connect().await?;
        b.busy_timeout(Duration::ZERO)?;
        // Warm the schema checks on both sessions. A schema without FKs
        // must still permit overlapping writers on disjoint rows.
        let first = a.transaction().await?;
        first.execute("INSERT INTO parent VALUES(2)", ()).await?;
        let second = b.transaction().await?;
        second.execute("INSERT INTO parent VALUES(3)", ()).await?;
        second.commit().await?;
        first.commit().await?;
        assert_eq!(
            a.prepare("SELECT count(*) FROM parent")
                .await?
                .query_row(())
                .await?
                .get::<i64>(0)?,
            3
        );
        // Migrate through a separately opened handle while both sessions are idle.
        let other = Database::open(dir.path().join("migration.db")).await?;
        other.connect().await?.execute_batch(CHILD).await?;
        assert!(matches!(
            b.transaction_with_behavior(TransactionBehavior::Concurrent)
                .await,
            Err(turso::Error::Misuse(_))
        ));
        let delete = a.transaction().await?;
        delete.execute("DELETE FROM parent", ()).await?;
        match b.transaction().await {
            Err(e) => assert!(is_contention(&e), "{e:?}"),
            Ok(_) => panic!("a pre-migration session bypassed the new FK"),
        }
        delete.commit().await?;
        let tx = b.transaction().await?;
        assert!(tx.execute("INSERT INTO child VALUES(1)", ()).await.is_err());
        tx.rollback().await?;
        other
            .connect()
            .await?
            .execute("DROP TABLE child", ())
            .await?;
        let first = a.transaction().await?;
        let second = b
            .transaction_with_behavior(TransactionBehavior::Concurrent)
            .await?;
        second.rollback().await?;
        first.rollback().await?;
        Ok(())
    })
}

#[test]
fn temporary_tables_and_views_cannot_hide_main_foreign_keys() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("temp.db")).await?;
        let mut observer = db.connect().await?;
        observer.busy_timeout(Duration::ZERO)?;
        observer.execute_batch(PARENT).await?;
        observer.execute_batch(CHILD).await?;
        observer
            .execute("CREATE TEMP TABLE child(owner INTEGER)", ())
            .await?;
        assert!(matches!(
            observer
                .transaction_with_behavior(TransactionBehavior::Concurrent)
                .await,
            Err(turso::Error::Misuse(_))
        ));
        observer
            .execute_batch("DROP TABLE temp.child; DROP TABLE main.child")
            .await?;
        for change in [
            r#"CREATE TEMP TABLE "Child""A"(owner INTEGER)"#,
            r#"CREATE TEMP VIEW "child""a" AS SELECT 1 AS owner"#,
            r#"CREATE TABLE temp.stage(owner INTEGER); ALTER TABLE temp.stage RENAME TO "child""A""#,
        ] {
            let mut session = db.connect().await?;
            session.execute_batch(change).await?;
            session.transaction().await?.commit().await?;
            observer
                .execute(
                    r#"CREATE TABLE "CHILD""a"(owner INTEGER REFERENCES parent(id))"#,
                    (),
                )
                .await?;
            match session
                .transaction_with_behavior(TransactionBehavior::Concurrent)
                .await
            {
                Err(turso::Error::Misuse(_)) => {}
                Err(e) => panic!("{change}: {e}"),
                Ok(_) => panic!("foreign key hidden by {change}"),
            }
            let tx = session.transaction().await?;
            tx.execute(r#"INSERT INTO main."child""a" VALUES(1)"#, ())
                .await?;
            match observer.transaction().await {
                Err(e) => assert!(is_contention(&e), "{e:?}"),
                Ok(_) => panic!("a temporary object concealed a main foreign key"),
            }
            tx.commit().await?;
            assert!(matches!(
                observer.execute("DELETE FROM parent", ()).await,
                Err(turso::Error::Constraint(_))
            ));
            observer
                .execute(r#"DROP TABLE main."child""a""#, ())
                .await?;
            session
                .transaction_with_behavior(TransactionBehavior::Concurrent)
                .await?
                .rollback()
                .await?;
        }
        Ok(())
    })
}

#[test]
fn managed_bindings_preserve_named_and_numbered_slots() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("params.db")).await?;
        let session = db.connect().await?;
        let mut statement = session.prepare("SELECT :a + :a + @b + $c, ?4").await?;
        for alias in ["?4", "?04", "?+4"] {
            let row = statement
                .query_row([("@b", 3), ("$c", 5), (alias, 11), (":a", 2)])
                .await?;
            assert_eq!((row.get::<i64>(0)?, row.get::<i64>(1)?), (12, 11));
        }
        assert!(statement
            .query_row([(":a", 2), ("@b", 3), ("?4", 1), ("?04", 9)])
            .await
            .is_err());
        let mut mixed = session.prepare("SELECT ?2, :a").await?;
        for row in [
            mixed.query_row([0, 7, 9]).await?,
            mixed.query_row([(":a", 9), ("?2", 7)]).await?,
        ] {
            assert_eq!((row.get::<i64>(0)?, row.get::<i64>(1)?), (7, 9));
        }
        assert!(mixed.query_row([7, 9]).await.is_err());
        assert!(mixed.query_row([(":b", 9), ("?2", 7)]).await.is_err());
        let mut gap = session.prepare_cached("SELECT ?1 + ?3 + ?3 + :x").await?;
        assert!(gap
            .query_row([("?1", 1), ("?2", 2), (":x", 4)])
            .await
            .is_err());
        let row = gap.query_row([(":x", 4), ("?3", 3), ("?1", 1)]).await?;
        assert_eq!(row.get::<i64>(0)?, 11);
        assert_eq!(gap.query_row([1, 0, 3, 4]).await?.get::<i64>(0)?, 11);
        for sql in ["SELECT ?0", "SELECT ?250001"] {
            assert!(session.query(sql, [0]).await.is_err());
        }
        Ok(())
    })
}

#[test]
fn cached_statements_validate_new_values_after_success_and_failure() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("cached.db")).await?;
        let session = db.connect().await?;
        session.execute("CREATE TABLE data(x INTEGER)", ()).await?;
        let mut insert = session
            .prepare_cached("INSERT INTO data VALUES(:a + ?2)")
            .await?;
        insert.execute([1, 2]).await?;
        assert!(insert.execute([1]).await.is_err());
        assert!(insert.execute([1.0, f64::NAN]).await.is_err());
        assert!(insert.execute([(":a", 7), ("?1", 8)]).await.is_err());
        insert.execute([("?2", 8), (":a", 5)]).await?;
        let mut lookup = session
            .prepare_cached("SELECT sum(x) FROM data WHERE x > ?2")
            .await?;
        assert_eq!(lookup.query_row([0, 0]).await?.get::<i64>(0)?, 16);
        assert!(lookup.query([0]).await.is_err());
        assert!(lookup.query_row([("?1", 3)]).await.is_err());
        assert!(lookup.query_row([("?2", f64::NEG_INFINITY)]).await.is_err());
        let mut rows = lookup.query([("?2", 3)]).await?;
        assert_eq!(rows.next().await?.unwrap().get::<i64>(0)?, 13);
        Ok(())
    })
}

#[test]
fn cached_inserts_observe_a_foreign_key_added_by_a_table_rebuild() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("rebuild.db")).await?;
        let mut first = db.connect().await?;
        let second = db.connect().await?;
        second.busy_timeout(Duration::ZERO)?;
        first.execute_batch(PARENT).await?;
        first
            .execute("CREATE TABLE child(owner INTEGER)", ())
            .await?;
        let sql = "INSERT INTO child VALUES(?1)";
        let mut prepared = second.prepare_cached(sql).await?;
        first.execute("DROP TABLE child", ()).await?;
        first.execute_batch(CHILD).await?;
        let tx = first.transaction().await?;
        tx.execute("DELETE FROM parent", ()).await?;
        assert!(is_contention(&prepared.execute([1]).await.unwrap_err()));
        assert!(is_contention(&second.execute(sql, [1]).await.unwrap_err()));
        tx.commit().await?;
        assert!(matches!(
            prepared.execute([1]).await,
            Err(turso::Error::Constraint(_))
        ));
        assert!(matches!(
            second.prepare_cached(sql).await?.execute([1]).await,
            Err(turso::Error::Constraint(_))
        ));
        assert_eq!(
            second
                .prepare("SELECT count(*) FROM child")
                .await?
                .query_row(())
                .await?
                .get::<i64>(0)?,
            0
        );
        Ok(())
    })
}

#[test]
fn transaction_control_cannot_escape_through_sql_or_driver_overrides() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("raw.db")).await?;
        let mut session = db.connect().await?;
        session.execute_batch(PARENT).await?;
        session.execute_batch(CHILD).await?;
        for sql in [
            " /* lead */ BeGiN CoNcUrReNt",
            "PRAGMA foreign_keys = OFF",
            "PRAGMA main.foreign_keys(0)",
            "SAVEPOINT sp",
            "ROLLBACK TO sp",
            "RELEASE sp",
            "SELECT 1; BEGIN CONCURRENT",
            "END TRANSACTION",
            "CREATE TRIGGER early AFTER INSERT ON child BEGIN COMMIT; END",
            "CREATE TRIGGER early AFTER INSERT ON child BEGIN ROLLBACK; END",
        ] {
            assert!(session.execute(sql, ()).await.is_err(), "{sql}");
            assert!(session.prepare(sql).await.is_err(), "{sql}");
            assert!(session.prepare_cached(sql).await.is_err(), "{sql}");
            assert!(session.query(sql, ()).await.is_err(), "{sql}");
            assert!(
                session
                    .execute_batch(format!("INSERT INTO parent VALUES(9); {sql}"))
                    .await
                    .is_err(),
                "{sql}"
            );
            assert_eq!(
                session
                    .prepare("SELECT count(*) FROM parent")
                    .await?
                    .query_row(())
                    .await?
                    .get::<i64>(0)?,
                1
            );
        }
        assert!(session
            .transaction_with_behavior(TransactionBehavior::Concurrent)
            .await
            .is_err());
        assert!(session.is_autocommit()?);
        Ok(())
    })
}

#[test]
fn a_callback_cannot_commit_before_returning_an_error() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("scoped.db")).await?;
        let reader = db.connect().await?;
        reader.execute_batch(PARENT).await?;
        let result: turso::Result<()> = db
            .with_transaction(async |tx| {
                tx.execute("DELETE FROM parent", ()).await?;
                assert!(tx
                    .execute_batch("INSERT INTO parent VALUES(2); END;")
                    .await
                    .is_err());
                assert!(tx.execute_batch(CHILD).await.is_err());
                assert_eq!(
                    tx.prepare("SELECT count(*) FROM parent")
                        .await?
                        .query_row(())
                        .await?
                        .get::<i64>(0)?,
                    0
                );
                let _ = tx.execute("COMMIT", ()).await;
                Err(turso::Error::Misuse("abort".into()))
            })
            .await;
        assert!(matches!(result, Err(turso::Error::Misuse(reason)) if reason == "abort"));
        assert_eq!(
            reader
                .prepare("SELECT count(*) FROM parent")
                .await?
                .query_row(())
                .await?
                .get::<i64>(0)?,
            1
        );
        Ok(())
    })
}

#[test]
fn immediate_decisions_reserve_the_writer_before_reading() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("duty.db")).await?;
        let mut second = db.connect().await?;
        second
            .execute_batch(
                "CREATE TABLE duty(id INTEGER PRIMARY KEY, active INTEGER NOT NULL);
             INSERT INTO duty VALUES(1,1),(2,1);",
            )
            .await?;
        second.busy_timeout(Duration::ZERO)?;
        let count = "SELECT count(*) FROM duty WHERE active=1";
        db.with_immediate_transaction(async |first| {
            assert_eq!(
                first
                    .prepare(count)
                    .await?
                    .query_row(())
                    .await?
                    .get::<i64>(0)?,
                2
            );
            match second
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .await
            {
                Err(e) => assert!(is_contention(&e), "{e:?}"),
                Ok(_) => panic!("two immediate writers overlapped"),
            }
            first
                .execute("UPDATE duty SET active=0 WHERE id=1", ())
                .await?;
            Ok(())
        })
        .await?;
        // The new decision reads the committed count instead of using a stale read.
        let tx = second
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .await?;
        let remaining = tx
            .prepare(count)
            .await?
            .query_row(())
            .await?
            .get::<i64>(0)?;
        if remaining > 1 {
            tx.execute("UPDATE duty SET active=0 WHERE id=2", ())
                .await?;
        }
        tx.commit().await?;
        assert_eq!(remaining, 1);
        assert_eq!(
            second
                .prepare(count)
                .await?
                .query_row(())
                .await?
                .get::<i64>(0)?,
            1
        );
        Ok(())
    })
}

#[test]
fn deferred_constraint_failures_release_the_writer_and_allow_session_reuse() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("deferred.db")).await?;
        let mut session = db.connect().await?;
        session.execute_batch(PARENT).await?;
        session
            .execute(
                "CREATE TABLE child(owner INTEGER REFERENCES parent(id)
                         DEFERRABLE INITIALLY DEFERRED)",
                (),
            )
            .await?;
        let tx = session.transaction().await?;
        tx.execute("INSERT INTO child VALUES(404)", ()).await?;
        let err = tx.commit().await.unwrap_err();
        assert!(!is_contention(&err), "{err:?}");
        assert!(session.is_autocommit()?);
        db.write_batch([("INSERT INTO child VALUES(1)", ())], 0)
            .await?;
        let tx = session.transaction().await?;
        assert_eq!(
            tx.prepare("SELECT sum(owner) FROM child")
                .await?
                .query_row(())
                .await?
                .get::<i64>(0)?,
            1
        );
        tx.commit().await?;
        Ok(())
    })
}

#[test]
fn dropped_guards_release_the_writer_and_discard_the_session() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("abandon.db")).await?;
        let mut session = db.connect().await?;
        assert!(!session.is_discarded()?);
        session.execute_batch(PARENT).await?;
        session.execute_batch(CHILD).await?;
        let rows = session.query("SELECT * FROM parent", ()).await?;
        assert!(matches!(
            session.is_discarded(),
            Err(turso::Error::Misuse(_))
        ));
        drop(rows);
        assert!(!session.is_discarded()?);
        session.transaction().await?.rollback().await?;
        assert!(!session.is_discarded()?);
        let tx = session.transaction().await?;
        tx.prepare_cached("DELETE FROM parent")
            .await?
            .execute(())
            .await?;
        drop(tx);
        assert!(session.is_discarded()?);
        assert!(session.transaction().await.is_err());
        assert!(session
            .execute("INSERT INTO parent VALUES(2)", ())
            .await
            .is_err());
        db.write_batch([("INSERT INTO child VALUES(1)", ())], 0)
            .await?;
        assert!(!db.connect().await?.is_discarded()?);
        Ok(())
    })
}

#[test]
fn auto_abort_cannot_turn_scoped_commands_into_independent_commits() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("conflict.db")).await?;
        let mut session = db.connect().await?;
        session.execute_batch(PARENT).await?;
        let tx = session.transaction().await?;
        let insert = "INSERT INTO parent VALUES(2)";
        let mut pending = tx.prepare(insert).await?;
        assert!(tx
            .execute("INSERT OR ROLLBACK INTO parent VALUES(1)", ())
            .await
            .is_err());
        assert!(tx.is_autocommit()?);
        assert!(pending.execute(()).await.is_err());
        drop(pending);
        assert!(tx.execute(insert, ()).await.is_err());
        assert!(tx.execute_batch(insert).await.is_err());
        assert!(tx.commit().await.is_err());
        assert_eq!(
            session
                .prepare("SELECT count(*) FROM parent")
                .await?
                .query_row(())
                .await?
                .get::<i64>(0)?,
            1
        );
        // Explicitly completing an already aborted guard leaves the session reusable.
        session.transaction().await?.rollback().await?;
        Ok(())
    })
}

#[test]
fn managed_script_preflight_preserves_literals_triggers_and_parameter_checks() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("script.db")).await?;
        let session = db.connect().await?;
        session
            .execute_batch(
                "CREATE TABLE ledger(id INTEGER PRIMARY KEY, note TEXT);
             CREATE TABLE audit(value TEXT);
             CREATE TRIGGER log_insert AFTER INSERT ON ledger BEGIN
                 INSERT INTO audit VALUES('COMMIT; ROLLBACK; BEGIN CONCURRENT');
                 INSERT INTO audit VALUES(NEW.note);
             END;",
            )
            .await?;
        let insert = "INSERT INTO ledger VALUES(?1,?2)";
        assert!(session.execute(insert, [1]).await.is_err());
        assert!(session
            .execute_batch("INSERT INTO ledger VALUES(3,'x'); INSERT INTO ledger VALUES(4,?1);")
            .await
            .is_err());
        // This time both statements pass preflight. The second one fails
        // during execution and must roll back the first and its trigger.
        assert!(session
            .execute_batch("INSERT INTO ledger VALUES(3,'x'); INSERT INTO ledger VALUES(3,'y');")
            .await
            .is_err());
        let mut prepared = session.prepare_cached(insert).await?;
        assert!(prepared.execute((3, f64::NAN)).await.is_err());
        prepared.execute((1, "END; ?2")).await?;
        let mut rows = session
            .query("SELECT value FROM audit ORDER BY rowid", ())
            .await?;
        assert!(session.execute("DELETE FROM ledger", ()).await.is_err());
        assert_eq!(
            rows.next().await?.unwrap().get::<String>(0)?,
            "COMMIT; ROLLBACK; BEGIN CONCURRENT"
        );
        assert_eq!(rows.next().await?.unwrap().get::<String>(0)?, "END; ?2");
        assert!(rows.next().await?.is_none());
        assert_eq!(session.execute("DELETE FROM ledger", ()).await?, 1);
        Ok(())
    })
}

#[test]
fn wrong_result_methods_cannot_write_before_reporting_an_error() -> Result<()> {
    block_on(async {
        for fk in [false, true] {
            let dir = tempfile::tempdir()?;
            let db = Database::open(dir.path().join("result.db")).await?;
            let mut session = db.connect().await?;
            session.execute_batch(PARENT).await?;
            if fk {
                session.execute_batch(CHILD).await?;
            }
            let observer = db.connect().await?;
            let mut ids = observer
                .prepare("SELECT group_concat(id) FROM parent")
                .await?;
            for sql in [
                "INSERT INTO parent VALUES(2) RETURNING id",
                "UPDATE parent SET id=4 WHERE id=1 RETURNING *",
                "DELETE FROM parent WHERE id=1 RETURNING id",
            ] {
                assert!(matches!(
                    session.execute(sql, ()).await,
                    Err(turso::Error::Misuse(_))
                ));
                assert_eq!(ids.query_row(()).await?.get::<String>(0)?, "1");
                let mut prepared = session.prepare_cached(sql).await?;
                assert!(matches!(
                    prepared.execute(()).await,
                    Err(turso::Error::Misuse(_))
                ));
                assert_eq!(ids.query_row(()).await?.get::<String>(0)?, "1");
            }
            let insert = "INSERT INTO parent VALUES(2) /* RETURNING id */";
            for sql in [insert, "DELETE FROM parent", "CREATE TABLE unexpected(z)"] {
                assert!(matches!(
                    session.query(sql, ()).await,
                    Err(turso::Error::Misuse(_))
                ));
                let mut prepared = session.prepare_cached(sql).await?;
                assert!(matches!(
                    prepared.query(()).await,
                    Err(turso::Error::Misuse(_))
                ));
                assert!(matches!(
                    prepared.query_row(()).await,
                    Err(turso::Error::Misuse(_))
                ));
                assert_eq!(ids.query_row(()).await?.get::<String>(0)?, "1");
            }
            assert_eq!(
                observer
                    .prepare("SELECT count(*) FROM sqlite_schema WHERE name='unexpected'")
                    .await?
                    .query_row(())
                    .await?
                    .get::<i64>(0)?,
                0
            );
            // Even a caller who explicitly commits after a method mismatch
            // must not persist the rejected operation or its script prefix.
            let tx = session.transaction().await?;
            assert!(tx.prepare(insert).await?.query_row(()).await.is_err());
            for tail in [
                "DELETE FROM parent RETURNING id",
                "SELECT 1",
                "PRAGMA foreign_keys",
            ] {
                assert!(matches!(
                    tx.execute_batch(format!("INSERT INTO parent VALUES(3); {tail}"))
                        .await,
                    Err(turso::Error::Misuse(_))
                ));
            }
            tx.commit().await?;
            assert_eq!(ids.query_row(()).await?.get::<String>(0)?, "1");
        }
        Ok(())
    })
}

#[test]
fn empty_returning_rolls_back_trigger_effects_on_standalone_query_row() -> Result<()> {
    block_on(async {
        for fk in [false, true] {
            let dir = tempfile::tempdir()?;
            let db = Database::open(dir.path().join("trigger.db")).await?;
            let session = db.connect().await?;
            session.execute_batch(PARENT).await?;
            if fk {
                session.execute_batch(CHILD).await?;
            }
            session
                .execute_batch(
                    "CREATE TABLE audit(id);
                CREATE TRIGGER record_attempt BEFORE INSERT ON parent BEGIN
                    INSERT INTO audit VALUES(NEW.id);
                END;",
                )
                .await?;
            let observer = db.connect().await?;
            let mut count = observer.prepare("SELECT count(*) FROM audit").await?;
            let mut insert = session
                .prepare_cached("INSERT INTO parent VALUES(?1) ON CONFLICT DO NOTHING RETURNING id")
                .await?;
            assert!(matches!(
                insert.query_row([1]).await,
                Err(turso::Error::QueryReturnedNoRows)
            ));
            assert_eq!(count.query_row(()).await?.get::<i64>(0)?, 0);
            assert_eq!(insert.query_row([2]).await?.get::<i64>(0)?, 2);
            assert_eq!(count.query_row(()).await?.get::<i64>(0)?, 1);
            // The cursor API treats zero rows as success, so the trigger runs.
            assert!(insert.query([2]).await?.next().await?.is_none());
            assert_eq!(count.query_row(()).await?.get::<i64>(0)?, 2);
        }
        Ok(())
    })
}

#[test]
fn returning_finishes_all_writes_before_exposing_the_first_row() -> Result<()> {
    block_on(async {
        for fk in [false, true] {
            let dir = tempfile::tempdir()?;
            let db = Database::open(dir.path().join("returning.db")).await?;
            let session = db.connect().await?;
            session.execute_batch(PARENT).await?;
            if fk {
                session.execute_batch(CHILD).await?;
            }
            let other = db.connect().await?;
            let mut insert = session
                .prepare_cached("INSERT INTO parent VALUES(2),(3),(4) RETURNING id")
                .await?;
            let mut rows = insert.query(()).await?;
            assert_eq!(rows.column_names(), ["id"]);
            assert_eq!(
                other
                    .prepare("SELECT count(*) FROM parent")
                    .await?
                    .query_row(())
                    .await?
                    .get::<i64>(0)?,
                4
            );
            assert!(rows.next().await?.is_some());
            drop(rows);
            assert_eq!(session.execute("DELETE FROM parent", ()).await?, 4);
            insert.query_row(()).await?;
            assert_eq!(
                other
                    .prepare("SELECT count(*) FROM parent")
                    .await?
                    .query_row(())
                    .await?
                    .get::<i64>(0)?,
                3
            );
            if fk {
                let mut invalid = session
                    .prepare("INSERT INTO child VALUES(2),(404) RETURNING owner")
                    .await?;
                assert!(invalid.query_row(()).await.is_err());
                assert_eq!(
                    other
                        .prepare("SELECT count(*) FROM child")
                        .await?
                        .query_row(())
                        .await?
                        .get::<i64>(0)?,
                    0
                );
            }
        }
        Ok(())
    })
}

#[test]
fn busy_statements_cannot_swallow_the_next_autocommit_write() -> Result<()> {
    block_on(async {
        for schema in [CHILD, "CREATE TABLE child(owner INTEGER)"] {
            for mode in ["execute", "query_row", "rows", "session_rows"] {
                let dir = tempfile::tempdir()?;
                let path = dir.path().join("busy.db");
                let query = "SELECT count(*) FROM child WHERE owner=2";
                {
                    let db = Database::open(&path).await?;
                    let mut owner = db.connect().await?;
                    let other = db.connect().await?;
                    other.busy_timeout(Duration::ZERO)?;
                    owner.execute_batch(PARENT).await?;
                    owner.execute_batch(schema).await?;
                    owner.execute("INSERT INTO parent VALUES(2)", ()).await?;
                    let sql = "INSERT INTO child VALUES(?1)";
                    let returning = "INSERT INTO child VALUES(?1) RETURNING owner";
                    let mut stmt = other
                        .prepare_cached(if mode == "execute" { sql } else { returning })
                        .await?;
                    let tx = owner
                        .transaction_with_behavior(TransactionBehavior::Immediate)
                        .await?;
                    tx.execute("DELETE FROM parent WHERE id=1", ()).await?;
                    let error = match mode {
                        "execute" => stmt.execute([1]).await.unwrap_err(),
                        "query_row" => stmt.query_row([1]).await.unwrap_err(),
                        "rows" => stmt.query([1]).await.err().expect("unexpected success"),
                        _ => other
                            .query(returning, [1])
                            .await
                            .err()
                            .expect("unexpected success"),
                    };
                    assert!(is_contention(&error), "{mode}: {error:?}");
                    tx.commit().await?;
                    // Leave the previously busy statement alive. A
                    // successful write must be visible to an independent reader.
                    assert_eq!(other.execute(sql, [2]).await?, 1);
                    assert_eq!(
                        owner
                            .prepare(query)
                            .await?
                            .query_row(())
                            .await?
                            .get::<i64>(0)?,
                        1,
                        "{mode}"
                    );
                    // Retrying the same cached statement must also survive
                    // close, with the new binding and fresh driver state.
                    match mode {
                        "execute" => assert_eq!(stmt.execute([2]).await?, 1),
                        "query_row" => assert_eq!(stmt.query_row([2]).await?.get::<i64>(0)?, 2),
                        _ => {
                            let mut rows = if mode == "rows" {
                                stmt.query([2]).await?
                            } else {
                                other.query(returning, [2]).await?
                            };
                            assert_eq!(rows.next().await?.unwrap().get::<i64>(0)?, 2);
                            assert!(rows.next().await?.is_none());
                        }
                    }
                }
                let reopened = Database::open(&path).await?.connect().await?;
                assert_eq!(
                    reopened
                        .prepare(query)
                        .await?
                        .query_row(())
                        .await?
                        .get::<i64>(0)?,
                    2,
                    "{mode}"
                );
            }
        }
        Ok(())
    })
}

#[test]
fn migrations_reject_active_transactions_and_streaming_cursors() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("policy.db");
        let db = Database::open(&path).await?;
        let mut worker = db.connect().await?;
        worker.execute_batch(PARENT).await?;
        // A separate open and a prepared DDL statement must share admission.
        let admin = Database::open(dir.path().join("./policy.db"))
            .await?
            .connect()
            .await?;
        admin.busy_timeout(Duration::ZERO)?;
        let mut add_child = admin.prepare(CHILD).await?;
        let tx = worker.transaction().await?;
        let result = add_child.execute(()).await;
        assert!(matches!(result, Err(turso::Error::Busy(_))), "{result:?}");
        tx.rollback().await?;
        let mut rows = worker.query("SELECT * FROM parent", ()).await?;
        assert!(matches!(
            admin.execute_batch(CHILD).await,
            Err(turso::Error::Busy(_))
        ));
        assert!(rows.next().await?.is_some());
        assert!(matches!(
            admin.execute_batch(CHILD).await,
            Err(turso::Error::Busy(_))
        ));
        assert!(rows.next().await?.is_none());
        add_child.execute(()).await?;
        drop(rows);
        assert!(matches!(
            worker
                .transaction_with_behavior(TransactionBehavior::Concurrent)
                .await,
            Err(turso::Error::Misuse(_))
        ));
        // Dropping an unfinished transaction discards its driver connection.
        let transaction = worker.transaction().await?;
        drop(transaction);
        admin.execute("DROP TABLE child", ()).await?;
        Ok(())
    })
}

#[test]
fn immediate_policy_reserves_before_decisions_and_rejects_overrides() -> Result<()> {
    use akidb_s::WritePolicy;
    block_on(async {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("immediate.db");
        let db = Database::open(&path)
            .await?
            .with_write_policy(WritePolicy::Immediate);
        let shared = db.clone();
        let mut other = shared.connect().await?;
        other.busy_timeout(Duration::ZERO)?;
        other.execute_batch(PARENT).await?;
        assert!(matches!(
            db.connect_native().await,
            Err(turso::Error::Misuse(_))
        ));
        assert!(matches!(
            other
                .transaction_with_behavior(TransactionBehavior::Concurrent)
                .await,
            Err(turso::Error::Misuse(_))
        ));
        // No foreign keys, and the first writer has yet to issue any SQL.
        db.with_transaction(async |first| {
            match other.transaction().await {
                Err(e) => assert!(is_contention(&e), "{e:?}"),
                Ok(_) => panic!("the second writer acquired a concurrent snapshot"),
            }
            for result in [
                other.execute("INSERT INTO parent VALUES(2)", ()).await,
                other
                    .prepare_cached("INSERT INTO parent VALUES(2)")
                    .await?
                    .execute(())
                    .await,
            ] {
                assert!(is_contention(&result.unwrap_err()));
            }
            let result = other
                .execute_batch("INSERT INTO parent VALUES(2); DELETE FROM parent;")
                .await;
            assert!(is_contention(&result.unwrap_err()));
            first.execute("INSERT INTO parent VALUES(3)", ()).await?;
            Ok(())
        })
        .await?;
        db.write_batch([("INSERT INTO parent VALUES(?1)", [4])], 0)
            .await?;
        let total = other
            .prepare("SELECT sum(id) FROM parent")
            .await?
            .query_row(())
            .await?
            .get::<i64>(0)?;
        assert_eq!(total, 8);

        // Backups and exports are internal operations and remain available.
        let native = dir.path().join("backup.db");
        let stock = dir.path().join("export.sqlite");
        db.backup(&native).await?;
        Database::verify_backup(&native).await?;
        db.export_sqlite(&stock).await?;
        akidb_s::verify_backup(stock)?;

        // No persistent change of mode on this file.
        let mut fresh = Database::open_existing(&path).await?.connect().await?;
        fresh
            .transaction_with_behavior(TransactionBehavior::Concurrent)
            .await?
            .rollback()
            .await?;
        Ok(())
    })
}

#[test]
fn failed_migration_releases_its_permit_and_leaves_other_databases_available() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let first = Database::open(dir.path().join("first.db")).await?;
        let second = Database::open(dir.path().join("second.db")).await?;
        let mut worker = first.connect().await?;
        worker.execute_batch(PARENT).await?;
        let mut rows = worker.query("SELECT * FROM parent", ()).await?;
        assert!(rows.next().await?.is_some());
        let admin = first.connect().await?;
        second.connect().await?.execute_batch(PARENT).await?;
        assert!(matches!(
            admin.execute_batch(CHILD).await,
            Err(turso::Error::Busy(_))
        ));
        drop(rows);
        let malformed = "CREATE TABLE attempted(v); INSERT INTO missing VALUES(1);";
        assert!(admin.execute_batch(malformed).await.is_err());
        worker.execute("CREATE TABLE attempted(v)", ()).await?;
        admin.execute_batch(CHILD).await?;
        worker.transaction().await?.rollback().await?;
        Ok(())
    })
}
