use akidb_s::{turso, Database, Session};
use anyhow::Result;
use futures_executor::block_on;

const ROWID: &str = "CREATE TABLE child(id INTEGER PRIMARY KEY REFERENCES parent)";
const RESTRICTED: &str =
    "CREATE TABLE child(id INTEGER PRIMARY KEY REFERENCES parent(id) ON DELETE RESTRICT)";
const PARTIAL: &str = "CREATE TABLE child(id INTEGER REFERENCES parent(id));
    CREATE INDEX subset ON child(id) WHERE id>50";
const DELETE: &str = "DELETE FROM parent WHERE id=1";
const ORPHANS: &str = "SELECT count(*) FROM child c LEFT JOIN parent p ON p.id=c.id
    WHERE c.id IS NOT NULL AND p.id IS NULL";

async fn number(session: &Session, sql: &str) -> turso::Result<i64> {
    session.prepare(sql).await?.query_row(()).await?.get(0)
}

async fn setup(db: &Database, child: &str) -> turso::Result<Session> {
    let session = db.connect().await?;
    session
        .execute_batch(format!(
            "CREATE TABLE parent(id INTEGER PRIMARY KEY, name TEXT UNIQUE);
        {child}; INSERT INTO parent VALUES(1,'one'),(2,'two'); INSERT INTO child VALUES(1);"
        ))
        .await?;
    Ok(session)
}

#[test]
fn parent_mutations_cannot_orphan_rowid_or_partially_indexed_children() -> Result<()> {
    block_on(async {
        for schema in [ROWID, PARTIAL] {
            let dir = tempfile::tempdir()?;
            let path = dir.path().join("mutate.db");
            {
                let db = Database::open(&path).await?;
                let session = setup(&db, schema).await?;
                for sql in [
                    DELETE,
                    "UPDATE parent SET id=4 WHERE id=1",
                    "INSERT OR REPLACE INTO parent VALUES(4,'one')",
                ] {
                    let result = session.execute(sql, ()).await;
                    assert!(
                        matches!(result, Err(turso::Error::Constraint(_))),
                        "{schema} {sql} {result:?}"
                    );
                }
                assert_eq!(number(&session, ORPHANS).await?, 0);
                session.execute("DELETE FROM parent WHERE id=2", ()).await?;
            }
            let reopened = Database::open(&path).await?.connect().await?;
            assert_eq!(number(&reopened, ORPHANS).await?, 0);
            assert_eq!(
                number(&reopened, "SELECT count(*) FROM parent WHERE id=1").await?,
                1
            );
        }
        Ok(())
    })
}

#[test]
fn reference_checks_cover_batches_callbacks_prepared_statements_and_returning() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("paths.db")).await?;
        let mut session = setup(&db, ROWID).await?;
        let other = "DELETE FROM parent WHERE id=2";
        assert!(db
            .write_batch([(other, ()), (DELETE, ())], 1)
            .await
            .is_err());
        assert_eq!(number(&session, "SELECT count(*) FROM parent").await?, 2);
        assert!(db
            .with_transaction(async |tx| tx.execute(DELETE, ()).await)
            .await
            .is_err());
        assert!(db
            .with_immediate_transaction(async |tx| tx.execute(DELETE, ()).await)
            .await
            .is_err());
        assert!(session
            .prepare_cached(DELETE)
            .await?
            .execute(())
            .await
            .is_err());
        assert!(session.execute_batch(DELETE).await.is_err());
        let returning = "DELETE FROM parent WHERE id=1 RETURNING id";
        assert!(session.query(returning, ()).await.is_err());
        assert!(session
            .prepare(returning)
            .await?
            .query_row(())
            .await
            .is_err());
        assert!(session
            .prepare_cached(returning)
            .await?
            .query(())
            .await
            .is_err());
        let tx = session.transaction().await?;
        assert!(tx.execute(DELETE, ()).await.is_err());
        assert!(tx.commit().await.is_err());
        assert!(session.is_autocommit()?);
        assert_eq!(number(&session, ORPHANS).await?, 0);
        db.write_batch([("DELETE FROM child", ()), (DELETE, ())], 0)
            .await?;
        assert_eq!(number(&session, "SELECT count(*) FROM parent").await?, 1);
        Ok(())
    })
}

#[test]
fn immediate_and_deferred_references_on_one_table_keep_their_timing() -> Result<()> {
    block_on(async {
        for deferred_first in [false, true] {
            let dir = tempfile::tempdir()?;
            let db = Database::open(dir.path().join("timing.db")).await?;
            let now = "REFERENCES parent(id)";
            let later = "REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED";
            let (first, second, immediate, deferred) = if deferred_first {
                (later, now, 2, 1)
            } else {
                (now, later, 1, 2)
            };
            let session = db.connect().await?;
            session
                .execute_batch(format!(
                    "CREATE TABLE parent(id INTEGER PRIMARY KEY);
                 CREATE TABLE child(id INTEGER PRIMARY KEY {first}, peer INTEGER,
                    FOREIGN KEY(peer) {second});
                 CREATE INDEX subset ON child(peer) WHERE peer>10;
                 INSERT INTO parent VALUES(1),(2);
                 INSERT INTO child VALUES(1,2);"
                ))
                .await?;
            for id in [immediate, deferred] {
                let delete = format!("DELETE FROM parent WHERE id={id}");
                let insert = format!("INSERT INTO parent VALUES({id})");
                let script = format!("{delete}; /* boundary */ {insert}");
                let expected = id == deferred;
                assert_eq!(
                    session.execute_batch(&script).await.is_ok(),
                    expected,
                    "{script}"
                );
                assert_eq!(
                    db.write_batch([(&delete, ()), (&insert, ())], 0)
                        .await
                        .is_ok(),
                    expected
                );
                assert_eq!(number(&session, "SELECT sum(id) FROM parent").await?, 3);
            }
        }
        Ok(())
    })
}

#[test]
fn restrict_checks_parent_changes_before_a_key_can_be_reused() -> Result<()> {
    block_on(async {
        for (column, index) in [
            ("INTEGER PRIMARY KEY", ""),
            ("INTEGER", "CREATE INDEX part ON child(id) WHERE id>9"),
            ("TEXT", ""),
        ] {
            let dir = tempfile::tempdir()?;
            let db = Database::open(dir.path().join("restrict.db")).await?;
            let schema = format!(
                "CREATE TABLE child(id {column} REFERENCES parent(id)
                                  ON DELETE RESTRICT ON UPDATE RESTRICT); {index}"
            );
            let mut session = setup(&db, &schema).await?;
            let replace = "INSERT OR REPLACE INTO parent VALUES(1,'changed')";
            let insert = "INSERT INTO parent VALUES(1,'changed')";
            for sql in [
                replace,
                "REPLACE INTO parent VALUES(1,'changed')",
                "UPDATE OR REPLACE parent SET id=1 WHERE id=2",
            ] {
                assert!(session.execute(sql, ()).await.is_err(), "{schema}: {sql}");
                assert!(session
                    .prepare_cached(sql)
                    .await?
                    .execute(())
                    .await
                    .is_err());
                assert!(session
                    .query(format!("{sql} RETURNING id"), ())
                    .await
                    .is_err());
                assert!(db.write_batch([(sql, ())], 1).await.is_err());
                assert!(session.execute_batch(sql).await.is_err());
            }
            assert!(session
                .execute_batch(format!("{DELETE};{insert}"))
                .await
                .is_err());
            let update = "UPDATE parent SET name='other' WHERE id=2";
            let err = db
                .write_batch([(update, ()), (DELETE, ()), (insert, ())], 0)
                .await
                .unwrap_err();
            let turso::Error::BatchStatementFailed { index, results, .. } = err else {
                panic!("expected a failed batch, got {err:?}");
            };
            assert_eq!(index, 1);
            assert!(matches!(&results[..], [Some(_), None, None]));
            assert_eq!(
                number(&session, "SELECT count(*) FROM parent WHERE name='two'").await?,
                1
            );
            let tx = session.transaction().await?;
            assert!(tx.execute(DELETE, ()).await.is_err());
            tx.rollback().await?;
            assert!(db
                .with_transaction(async |tx| {
                    tx.execute("UPDATE parent SET id=3 WHERE id=1", ()).await?;
                    tx.execute(insert, ()).await
                })
                .await
                .is_err());
            assert_eq!(
                number(&session, "SELECT count(*) FROM parent WHERE name='one'").await?,
                1
            );
            session.execute("INSERT INTO parent VALUES(1,'edited') ON CONFLICT(id) DO UPDATE SET name=excluded.name", ()).await?;
            session
                .execute_batch(
                    "CREATE TABLE notes(id INTEGER PRIMARY KEY);
                REPLACE INTO notes VALUES(1); DELETE FROM parent WHERE id=2",
                )
                .await?;
            assert_eq!(
                number(&session, "SELECT count(*) FROM parent WHERE name='edited'").await?,
                1
            );
            assert_eq!(number(&session, ORPHANS).await?, 0);
        }
        Ok(())
    })
}

#[test]
fn restrict_catches_implicit_replacements_in_parent_defaults_and_triggers() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("defaults.db")).await?;
        let session = db.connect().await?;
        for definition in [
            "id INTEGER PRIMARY KEY ON CONFLICT REPLACE",
            "id INTEGER PRIMARY KEY, name TEXT UNIQUE ON CONFLICT REPLACE",
            "id INTEGER, PRIMARY KEY(id) ON CONFLICT REPLACE",
            "id INTEGER PRIMARY KEY, name TEXT, UNIQUE(name) ON CONFLICT REPLACE",
        ] {
            let result = session
                .execute_batch(format!("CREATE TABLE parent({definition}); {RESTRICTED}"))
                .await;
            assert!(
                matches!(result, Err(turso::Error::Misuse(_))),
                "{definition}: {result:?}"
            );
            assert_eq!(
                number(
                    &session,
                    "SELECT count(*) FROM main.sqlite_schema WHERE name='parent'"
                )
                .await?,
                0
            );
        }
        session
            .execute_batch(format!(
                "CREATE TABLE parent(id INTEGER PRIMARY KEY, name TEXT);
             {RESTRICTED}; CREATE TABLE events(k INTEGER); CREATE TABLE notes(id INTEGER PRIMARY KEY);
             INSERT INTO parent VALUES(1,'one'); INSERT INTO child VALUES(1);"
            ))
            .await?;
        for trigger in [
            "CREATE TRIGGER a AFTER INSERT ON events BEGIN REPLACE INTO parent VALUES(1,'new'); END",
            "CREATE TEMP TRIGGER b AFTER INSERT ON main.events BEGIN UPDATE OR REPLACE parent SET id=1; END",
            "CREATE TRIGGER c AFTER INSERT ON events BEGIN DELETE FROM parent; INSERT INTO parent VALUES(1,'new'); END",
        ] {
            let result = session.execute_batch(trigger).await;
            assert!(matches!(result, Err(turso::Error::Misuse(_))), "{trigger}: {result:?}");
        }
        session
            .execute_batch(
                "CREATE TRIGGER audit AFTER INSERT ON events BEGIN
                REPLACE INTO notes VALUES(new.k);
             END;
             INSERT INTO events VALUES(42);",
            )
            .await?;
        assert_eq!(number(&session, "SELECT id FROM notes").await?, 42);
        assert_eq!(
            number(&session, "SELECT id FROM parent WHERE name='one'").await?,
            1
        );
        Ok(())
    })
}

#[test]
fn outer_replace_cannot_override_an_ordinary_trigger_on_a_restricted_parent() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("trigger-replace.db")).await?;
        let session = setup(&db, RESTRICTED).await?;
        session
            .execute_batch(
                "CREATE TABLE events(k INTEGER PRIMARY KEY, label TEXT);
                 CREATE TRIGGER add_parent AFTER INSERT ON events BEGIN
                     INSERT INTO parent VALUES(NEW.k, NEW.label);
                 END;",
            )
            .await?;
        let replace = "INSERT OR REPLACE INTO events VALUES(1,'changed')";
        let result = session.execute(replace, ()).await;
        assert!(matches!(result, Err(turso::Error::Misuse(_))), "{result:?}");
        let prior = "INSERT INTO events VALUES(4,'four')";
        assert!(session
            .execute_batch(format!("{prior}; {replace}"))
            .await
            .is_err());
        assert!(db
            .write_batch([(prior, ()), (replace, ())], 0)
            .await
            .is_err());
        assert_eq!(number(&session, "SELECT count(*) FROM events").await?, 0);
        assert_eq!(number(&session, "SELECT count(*) FROM parent").await?, 2);
        assert_eq!(
            number(&session, "SELECT id FROM parent WHERE name='one'").await?,
            1
        );
        assert_eq!(number(&session, "SELECT id FROM child").await?, 1);

        session
            .execute("INSERT INTO events VALUES(3,'three')", ())
            .await?;
        assert_eq!(
            number(&session, "SELECT id FROM parent WHERE name='three'").await?,
            3
        );
        Ok(())
    })
}

#[test]
fn inherited_replace_checks_trigger_chains_on_the_executing_session() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("temporary-trigger.db")).await?;
        let session = setup(&db, RESTRICTED).await?;
        session
            .execute_batch(
                "CREATE TABLE events(k INTEGER PRIMARY KEY);
                 CREATE TABLE relay(k INTEGER PRIMARY KEY);
                 CREATE TRIGGER forward AFTER INSERT ON events BEGIN
                     INSERT INTO relay VALUES(NEW.k);
                 END;",
            )
            .await?;
        let sql = "INSERT OR REPLACE INTO main.EVENTS VALUES(1)";
        let mut statement = session.prepare_cached(sql).await?;
        session
            .execute_batch(
                "CREATE TEMP TRIGGER add_parent AFTER INSERT ON main.relay BEGIN
                     INSERT INTO Parent VALUES(NEW.k,'changed');
                 END;",
            )
            .await?;
        assert!(matches!(
            statement.execute(()).await,
            Err(turso::Error::Misuse(_))
        ));
        assert_eq!(number(&session, "SELECT count(*) FROM relay").await?, 0);
        // The same main schema on another connection has no TEMP trigger.
        db.connect().await?.execute(sql, ()).await?;
        assert_eq!(number(&session, "SELECT k FROM relay").await?, 1);
        assert_eq!(
            number(&session, "SELECT id FROM parent WHERE name='one'").await?,
            1
        );
        Ok(())
    })
}

#[test]
fn inherited_replace_checks_upsert_trigger_chains() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("upsert-trigger-replace.db")).await?;
        let session = setup(&db, RESTRICTED).await?;
        session
            .execute_batch(
                "CREATE TABLE events(k INTEGER PRIMARY KEY);
                 CREATE TABLE relay(k INTEGER PRIMARY KEY);
                 INSERT INTO relay VALUES(1);
                 CREATE TRIGGER forward AFTER INSERT ON events BEGIN
                     INSERT INTO relay VALUES(NEW.k)
                     ON CONFLICT(k) DO UPDATE SET k=excluded.k;
                 END;
                 CREATE TRIGGER add_parent AFTER UPDATE ON relay BEGIN
                     INSERT INTO parent VALUES(NEW.k,'changed');
                 END;",
            )
            .await?;
        let result = session
            .execute("INSERT OR REPLACE INTO events VALUES(1)", ())
            .await;
        assert!(matches!(result, Err(turso::Error::Misuse(_))), "{result:?}");
        assert_eq!(number(&session, "SELECT count(*) FROM events").await?, 0);
        assert_eq!(
            number(&session, "SELECT id FROM parent WHERE name='one'").await?,
            1
        );
        Ok(())
    })
}

#[test]
fn do_nothing_upserts_are_not_restricted_parent_updates() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("deferred-do-nothing.db")).await?;
        let session = db.connect().await?;
        session
            .execute("CREATE TABLE parent(id INTEGER PRIMARY KEY)", ())
            .await?;
        session
            .execute_batch(
                "CREATE TABLE child(id INTEGER PRIMARY KEY REFERENCES parent(id)
                     ON UPDATE RESTRICT DEFERRABLE INITIALLY DEFERRED);
                 CREATE TRIGGER ensure_parent AFTER INSERT ON child BEGIN
                     INSERT INTO parent(id) VALUES(NEW.id) ON CONFLICT(id) DO NOTHING;
                 END;
                 INSERT INTO parent VALUES(1);
                 INSERT INTO child VALUES(1);",
            )
            .await?;
        assert_eq!(number(&session, "SELECT count(*) FROM parent").await?, 1);
        assert_eq!(number(&session, ORPHANS).await?, 0);
        Ok(())
    })
}

#[test]
fn do_nothing_upserts_do_not_follow_update_triggers() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("do-nothing-trigger-replace.db")).await?;
        let session = setup(&db, RESTRICTED).await?;
        session
            .execute_batch(
                "CREATE TABLE events(k INTEGER PRIMARY KEY);
                 CREATE TABLE relay(k INTEGER PRIMARY KEY);
                 INSERT INTO relay VALUES(1);
                 CREATE TRIGGER forward AFTER INSERT ON events BEGIN
                     INSERT INTO relay VALUES(NEW.k) ON CONFLICT(k) DO NOTHING;
                 END;
                 CREATE TRIGGER add_parent AFTER UPDATE ON relay BEGIN
                     INSERT INTO parent VALUES(NEW.k,'changed');
                 END;",
            )
            .await?;
        session
            .execute("INSERT OR REPLACE INTO events VALUES(1)", ())
            .await?;
        assert_eq!(number(&session, "SELECT count(*) FROM events").await?, 1);
        assert_eq!(
            number(&session, "SELECT id FROM parent WHERE name='one'").await?,
            1
        );
        Ok(())
    })
}

#[test]
fn trigger_writes_cannot_break_either_reference_to_the_same_parent() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("trigger.db")).await?;
        let session = db.connect().await?;
        session
            .execute_batch(
                "CREATE TABLE parent(id INTEGER PRIMARY KEY);
             CREATE TABLE child(id INTEGER PRIMARY KEY REFERENCES parent,
                                peer INTEGER REFERENCES parent);
             CREATE INDEX part ON child(peer) WHERE peer>100;
             CREATE TABLE actions(key INTEGER);
             CREATE TRIGGER remove_parent AFTER INSERT ON actions BEGIN
                 DELETE FROM parent WHERE id=NEW.key;
             END;
             INSERT INTO parent VALUES(1),(2),(3);
             INSERT INTO child VALUES(1,2);",
            )
            .await?;
        for key in [1, 2] {
            let result = session
                .execute("INSERT INTO actions VALUES(?1)", [key])
                .await;
            assert!(
                matches!(result, Err(turso::Error::Constraint(_))),
                "{result:?}"
            );
        }
        session.execute("INSERT INTO actions VALUES(3)", ()).await?;
        assert_eq!(number(&session, "SELECT count(*) FROM actions").await?, 1);
        assert_eq!(number(&session, "SELECT sum(id) FROM parent").await?, 3);
        db.export_sqlite(dir.path().join("verified.sqlite")).await?;
        Ok(())
    })
}

#[test]
fn trigger_deletion_cannot_be_repaired_after_an_immediate_check() -> Result<()> {
    block_on(async {
        for batch in [false, true] {
            let dir = tempfile::tempdir()?;
            let db = Database::open(dir.path().join("trigger-timing.db")).await?;
            let session = setup(&db, ROWID).await?;
            session
                .execute_batch(
                    "CREATE TABLE actions(key INTEGER);
                     CREATE TRIGGER remove_parent AFTER INSERT ON actions BEGIN
                         DELETE FROM parent WHERE id=NEW.key;
                     END;",
                )
                .await?;
            let remove = "INSERT INTO actions VALUES(1)";
            let restore = "INSERT INTO parent VALUES(1,'restored')";
            let result = if batch {
                db.write_batch([(remove, ()), (restore, ())], 0)
                    .await
                    .map(|_| ())
            } else {
                session.execute_batch(format!("{remove}; {restore}")).await
            };
            let constraint = match &result {
                Err(turso::Error::Constraint(_)) => true,
                Err(turso::Error::BatchStatementFailed { error, .. }) => {
                    matches!(error.as_ref(), turso::Error::Constraint(_))
                }
                _ => false,
            };
            assert!(constraint, "batch={batch}: {result:?}");
            assert_eq!(number(&session, "SELECT count(*) FROM actions").await?, 0);
            assert_eq!(
                number(&session, "SELECT id FROM parent WHERE id=1").await?,
                1
            );
            assert_eq!(number(&session, ORPHANS).await?, 0);
        }
        Ok(())
    })
}

#[test]
fn deferred_restrict_rejects_implicit_parent_replace() -> Result<()> {
    block_on(async {
        for batch in [false, true] {
            let dir = tempfile::tempdir()?;
            let db = Database::open(dir.path().join("deferred-implicit-replace.db")).await?;
            db.connect_native()
                .await?
                .execute_batch(
                    "CREATE TABLE parent(id INTEGER PRIMARY KEY,
                        name TEXT UNIQUE ON CONFLICT REPLACE);
                     CREATE TABLE child(id INTEGER REFERENCES parent(id)
                         ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
                     INSERT INTO parent VALUES(1,'one');
                     INSERT INTO child VALUES(1);",
                )
                .await?;
            let session = db.connect().await?;
            let replace = "INSERT INTO parent VALUES(2,'one')";
            let restore = "INSERT INTO parent VALUES(1,'restored')";
            let result = if batch {
                db.write_batch([(replace, ()), (restore, ())], 0)
                    .await
                    .map(|_| ())
            } else {
                session.execute_batch(format!("{replace}; {restore}")).await
            };
            let rejected = match &result {
                Err(turso::Error::Constraint(_) | turso::Error::Misuse(_)) => true,
                Err(turso::Error::BatchStatementFailed { error, .. }) => {
                    matches!(error.as_ref(), turso::Error::Constraint(_))
                }
                _ => false,
            };
            assert!(rejected, "batch={batch}: {result:?}");
            assert_eq!(number(&session, "SELECT id FROM parent").await?, 1);
            assert_eq!(number(&session, ORPHANS).await?, 0);
        }
        Ok(())
    })
}

#[test]
fn plain_parent_inserts_do_not_run_deferred_delete_checks() -> Result<()> {
    block_on(async {
        for batch in [false, true] {
            let dir = tempfile::tempdir()?;
            let db = Database::open(dir.path().join("deferred-parent-insert.db")).await?;
            let session = setup(
                &db,
                "CREATE TABLE child(id INTEGER REFERENCES parent(id)
                    ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED)",
            )
            .await?;
            let writes = [
                "INSERT INTO child VALUES(3)",
                "INSERT INTO parent VALUES(4,'other')",
                "INSERT INTO parent VALUES(3,'three')",
            ];
            if batch {
                db.write_batch(writes.map(|sql| (sql, ())), 0).await?;
            } else {
                session.execute_batch(writes.join(";")).await?;
            }
            assert_eq!(number(&session, "SELECT count(*) FROM parent").await?, 4);
            assert_eq!(number(&session, "SELECT count(*) FROM child").await?, 2);
            assert_eq!(number(&session, ORPHANS).await?, 0);
        }
        Ok(())
    })
}

#[test]
fn trigger_update_cannot_defer_a_restrict_check() -> Result<()> {
    block_on(async {
        for trigger in [
            "UPDATE parent SET id=2 WHERE id=1;",
            "INSERT INTO parent VALUES(1) ON CONFLICT(id) DO UPDATE SET id=2;",
        ] {
            for batch in [false, true] {
                let dir = tempfile::tempdir()?;
                let db = Database::open(dir.path().join("trigger-update-restrict.db")).await?;
                db.connect_native()
                    .await?
                    .execute_batch(format!(
                        "CREATE TABLE parent(id INTEGER PRIMARY KEY);
                         CREATE TABLE child(id INTEGER PRIMARY KEY REFERENCES parent(id)
                             ON UPDATE RESTRICT DEFERRABLE INITIALLY DEFERRED);
                         CREATE TABLE events(k INTEGER PRIMARY KEY);
                         CREATE TRIGGER change_parent AFTER INSERT ON events BEGIN {trigger} END;
                         INSERT INTO parent VALUES(1);
                         INSERT INTO child VALUES(1);"
                    ))
                    .await?;
                let session = db.connect().await?;
                let change = "INSERT INTO events VALUES(1)";
                let restore = "INSERT INTO parent VALUES(1)";
                let result = if batch {
                    db.write_batch([(change, ()), (restore, ())], 0)
                        .await
                        .map(|_| ())
                } else {
                    session.execute_batch(format!("{change}; {restore}")).await
                };
                assert!(
                    matches!(result, Err(turso::Error::Misuse(_))),
                    "trigger={trigger} batch={batch}: {result:?}"
                );
                assert_eq!(number(&session, "SELECT count(*) FROM events").await?, 0);
                assert_eq!(number(&session, "SELECT id FROM parent").await?, 1);
                assert_eq!(number(&session, ORPHANS).await?, 0);
            }
        }
        Ok(())
    })
}

#[test]
fn immediate_child_write_cannot_be_repaired_by_a_later_statement() -> Result<()> {
    block_on(async {
        for batch in [false, true] {
            let dir = tempfile::tempdir()?;
            let db = Database::open(dir.path().join("child-timing.db")).await?;
            let session = setup(&db, ROWID).await?;
            let insert = "INSERT INTO child VALUES(404)";
            let remove = "DELETE FROM child WHERE id=404";
            let result = if batch {
                db.write_batch([(insert, ()), (remove, ())], 0)
                    .await
                    .map(|_| ())
            } else {
                session.execute_batch(format!("{insert}; {remove}")).await
            };
            let constraint = match &result {
                Err(turso::Error::Constraint(_)) => true,
                Err(turso::Error::BatchStatementFailed { error, .. }) => {
                    matches!(error.as_ref(), turso::Error::Constraint(_))
                }
                _ => false,
            };
            assert!(constraint, "batch={batch}: {result:?}");
            assert_eq!(number(&session, "SELECT count(*) FROM child").await?, 1);
            assert_eq!(number(&session, ORPHANS).await?, 0);
        }
        Ok(())
    })
}

#[test]
fn implicit_replace_cannot_be_repaired_after_an_immediate_check() -> Result<()> {
    block_on(async {
        for batch in [false, true] {
            let dir = tempfile::tempdir()?;
            let db = Database::open(dir.path().join("implicit-replace-timing.db")).await?;
            let session = db.connect().await?;
            session
                .execute_batch(
                    "CREATE TABLE parent(id INTEGER PRIMARY KEY,
                        name TEXT UNIQUE ON CONFLICT REPLACE);
                     CREATE TABLE child(id INTEGER PRIMARY KEY REFERENCES parent(id));
                     INSERT INTO parent VALUES(1,'one');
                     INSERT INTO child VALUES(1);",
                )
                .await?;
            let replace = "INSERT INTO parent VALUES(2,'one')";
            let restore = "INSERT INTO parent VALUES(1,'restored')";
            let result = if batch {
                db.write_batch([(replace, ()), (restore, ())], 0)
                    .await
                    .map(|_| ())
            } else {
                session.execute_batch(format!("{replace}; {restore}")).await
            };
            let constraint = match &result {
                Err(turso::Error::Constraint(_)) => true,
                Err(turso::Error::BatchStatementFailed { error, .. }) => {
                    matches!(error.as_ref(), turso::Error::Constraint(_))
                }
                _ => false,
            };
            assert!(constraint, "batch={batch}: {result:?}");
            assert_eq!(number(&session, "SELECT id FROM parent").await?, 1);
            assert_eq!(number(&session, ORPHANS).await?, 0);
        }
        Ok(())
    })
}

#[test]
fn schema_changes_cannot_hide_a_violation_in_the_same_script() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("ddl.db")).await?;
        let session = setup(&db, PARTIAL).await?;
        let result = session
            .execute_batch("DELETE FROM parent WHERE id=1; DROP INDEX subset;")
            .await;
        assert!(
            matches!(result, Err(turso::Error::Constraint(_))),
            "{result:?}"
        );
        assert_eq!(number(&session, ORPHANS).await?, 0);
        assert_eq!(
            number(
                &session,
                "SELECT count(*) FROM sqlite_schema WHERE name='subset'"
            )
            .await?,
            1
        );
        Ok(())
    })
}

#[test]
fn changing_partial_indexes_refreshes_checks_on_idle_connections() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("refresh.db");
        let db = Database::open(&path).await?;
        let session = setup(&db, "CREATE TABLE child(id INTEGER REFERENCES parent(id))").await?;
        let mut delete = session.prepare_cached(DELETE).await?;
        let other = Database::open(&path).await?.connect().await?;
        for i in 0..3 {
            // An aborted migration can reuse a schema version on the next DDL.
            assert!(other
                .execute_batch(
                    "CREATE INDEX full_idx ON child(id); INSERT INTO parent VALUES(1,'duplicate')"
                )
                .await
                .is_err());
            assert_eq!(
                number(
                    &session,
                    "SELECT count(*) FROM sqlite_schema WHERE name='full_idx'"
                )
                .await?,
                0
            );
            other
                .execute(format!("CREATE INDEX part{i} ON child(id) WHERE id>10"), ())
                .await?;
            assert!(delete.execute(()).await.is_err());
            assert_eq!(number(&session, ORPHANS).await?, 0);
            other.execute(format!("DROP INDEX part{i}"), ()).await?;
            assert!(delete.execute(()).await.is_err());
        }
        Ok(())
    })
}

#[test]
fn checks_support_deferred_composite_keys_collation_and_nulls() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("composite.db")).await?;
        let session = db.connect().await?;
        session
            .execute_batch(
                r#"
            CREATE TABLE regions(name TEXT COLLATE NOCASE, code INTEGER, PRIMARY KEY(name,code));
            CREATE TABLE links(label TEXT, num INTEGER,
                FOREIGN KEY(label,num) REFERENCES regions DEFERRABLE INITIALLY DEFERRED);
            CREATE INDEX small ON links(label,num) WHERE num < 0;
            INSERT INTO regions VALUES('North',1);
            INSERT INTO links VALUES('NORTH',1), ('Missing',NULL);
        "#,
            )
            .await?;
        // Turso 0.8.4 rejects this valid child-first order with the partial
        // index. An error must undo both writes, including the new parent.
        let child = "INSERT INTO links VALUES('South',2)";
        let parent = "INSERT INTO regions VALUES('south',2)";
        let result = db.write_batch([(child, ()), (parent, ())], 0).await;
        assert!(
            matches!(result, Err(turso::Error::Constraint(_))),
            "{result:?}"
        );
        assert_eq!(number(&session, "SELECT count(*) FROM links").await?, 2);
        assert_eq!(number(&session, "SELECT count(*) FROM regions").await?, 1);
        db.write_batch([(parent, ()), (child, ())], 0).await?;
        assert!(session
            .execute("DELETE FROM regions WHERE code=1", ())
            .await
            .is_err());
        assert_eq!(number(&session, "SELECT count(*) FROM links").await?, 3);
        assert_eq!(number(&session, "SELECT count(*) FROM regions").await?, 2);
        db.export_sqlite(dir.path().join("verified.sqlite")).await?;
        Ok(())
    })
}

fn assert_mismatch<T: std::fmt::Debug>(result: turso::Result<T>) {
    assert!(
        matches!(&result, Err(turso::Error::Constraint(message)) if message.contains("foreign key mismatch")),
        "{result:?}"
    );
}

#[test]
fn parent_unique_index_must_use_the_referenced_column_collation() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("index-collation.db")).await?;
        let session = db.connect().await?;
        let parent = "CREATE TABLE parent(k TEXT);
                      CREATE UNIQUE INDEX parent_key ON parent(k COLLATE NOCASE);
                      INSERT INTO parent VALUES('North');";
        let child = "CREATE TABLE child(k TEXT REFERENCES parent(k));
                     INSERT INTO child VALUES('North');";
        let sqlite = akidb_s::rusqlite::Connection::open_in_memory()?;
        sqlite.execute_batch("PRAGMA foreign_keys=ON")?;
        sqlite.execute_batch(parent)?;
        let error = sqlite.execute_batch(child).unwrap_err();
        assert!(
            error.to_string().contains("foreign key mismatch"),
            "{error}"
        );

        session.execute_batch(parent).await?;
        assert_mismatch(session.execute_batch(child).await);
        assert_eq!(
            number(
                &session,
                "SELECT count(*) FROM sqlite_schema WHERE name='child'"
            )
            .await?,
            0
        );
        // A second, compatible unique index makes this reference valid.
        session
            .execute("CREATE UNIQUE INDEX valid_key ON parent(k)", ())
            .await?;
        session.execute_batch(child).await?;
        assert_eq!(number(&session, "SELECT count(*) FROM child").await?, 1);
        assert_mismatch(session.execute("DROP INDEX valid_key", ()).await);
        session
            .execute("INSERT INTO child VALUES('North')", ())
            .await?;
        assert_eq!(number(&session, "SELECT count(*) FROM child").await?, 2);
        Ok(())
    })
}

#[test]
fn existing_composite_reference_checks_each_parent_collation() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("existing-collation.db")).await?;
        // Simulate a schema accepted before collation checks were added.
        db.connect_native()
            .await?
            .execute_batch(
                "CREATE TABLE regions(code INTEGER, label TEXT COLLATE NOCASE);
                 CREATE UNIQUE INDEX bad_key ON regions(code,label COLLATE BINARY);
                 CREATE UNIQUE INDEX partial_key ON regions(code,label) WHERE code>0;
                 CREATE TABLE links(num INTEGER, name TEXT,
                     FOREIGN KEY(num,name) REFERENCES regions(code,LABEL));
                 INSERT INTO regions VALUES(1,'North');",
            )
            .await?;
        let session = db.connect().await?;
        let insert = "INSERT INTO links VALUES(1,'North')";
        assert_mismatch(session.execute(insert, ()).await);
        assert_eq!(number(&session, "SELECT count(*) FROM links").await?, 0);
        session
            .execute("CREATE UNIQUE INDEX good_key ON regions(code,label)", ())
            .await?;
        session.execute(insert, ()).await?;
        assert_eq!(number(&session, "SELECT count(*) FROM links").await?, 1);
        Ok(())
    })
}

#[test]
fn unrelated_expression_indexes_do_not_break_reference_checks() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("expression-index.db")).await?;
        let session = db.connect().await?;
        session
            .execute_batch(
                "CREATE TABLE parent(id INTEGER PRIMARY KEY, label TEXT);
                 CREATE UNIQUE INDEX normalized_label ON parent(lower(label));
                 CREATE TABLE child(owner INTEGER REFERENCES parent(id));
                 INSERT INTO parent VALUES(1,'North');
                 INSERT INTO child VALUES(1);",
            )
            .await?;
        assert!(session.execute("DELETE FROM parent", ()).await.is_err());
        assert_eq!(number(&session, "SELECT count(*) FROM parent").await?, 1);
        db.export_sqlite(dir.path().join("verified.sqlite")).await?;
        Ok(())
    })
}

#[test]
fn parent_collation_and_affinity_govern_reference_checks() -> Result<()> {
    block_on(async {
        for (parent, child, first, second) in [
            ("TEXT COLLATE NOCASE", "TEXT", "'North'", "'NORTH'"),
            ("INTEGER", "TEXT", "1", "'01'"),
            ("TEXT", "INTEGER", "'1'", "1"),
            ("INTEGER", "BLOB", "1", "'1'"),
        ] {
            let dir = tempfile::tempdir()?;
            let db = Database::open(dir.path().join("match.db")).await?;
            let session = db.connect().await?;
            session
                .execute_batch(format!(
                    "CREATE TABLE parent(k {parent} PRIMARY KEY);
                 CREATE TABLE child(k {child} REFERENCES parent(k));
                 CREATE INDEX lookup ON child(k);
                 INSERT INTO parent VALUES({first});
                 INSERT INTO child VALUES({second});"
                ))
                .await?;
            let result = session.execute("DELETE FROM parent", ()).await;
            assert!(
                matches!(result, Err(turso::Error::Constraint(_))),
                "{parent} {child} {result:?}"
            );
            assert_eq!(number(&session, "SELECT count(*) FROM parent").await?, 1);
            db.export_sqlite(dir.path().join("verified.sqlite")).await?;
        }
        Ok(())
    })
}

#[test]
fn rowid_reference_checks_cover_integer_bounds_affinity_and_nulls() -> Result<()> {
    block_on(async {
        for orphan in [
            "'-9223372036854775809'",
            "'9223372036854775808'",
            "42.5",
            "x'3432'",
        ] {
            let dir = tempfile::tempdir()?;
            let path = dir.path().join("rowid-check.db");
            let db = Database::open(&path).await?;
            {
                let session = db.connect().await?;
                session
                    .execute_batch(
                        r#"CREATE TABLE parent("Row Key" INTEGER PRIMARY KEY);
                        CREATE TABLE child(ref BLOB REFERENCES parent("Row Key"));
                        CREATE TABLE ticks(n INTEGER);
                        INSERT INTO parent VALUES(-9223372036854775808), (42), (9223372036854775807);
                        INSERT INTO child VALUES(NULL), ('-9223372036854775808'), (42.0),
                            ('00042'), ('9223372036854775807');
                        INSERT INTO ticks VALUES(0);"#,
                    )
                    .await?;
                session.execute("UPDATE ticks SET n=1", ()).await?;
                assert_eq!(number(&session, "SELECT count(*) FROM child").await?, 5);
            }
            {
                // Simulate an existing file previously written without foreign keys.
                let native = db.connect_native().await?;
                native.execute("PRAGMA foreign_keys=OFF", ()).await?;
                native
                    .execute(format!("INSERT INTO child VALUES({orphan})"), ())
                    .await?;
            }
            drop(db);

            let db = Database::open_existing(&path).await?;
            let session = db.connect().await?;
            let result = session.execute("UPDATE ticks SET n=2", ()).await;
            assert!(
                matches!(result, Err(turso::Error::Constraint(_))),
                "{orphan} {result:?}"
            );
            assert_eq!(number(&session, "SELECT n FROM ticks").await?, 1);
        }
        Ok(())
    })
}

#[test]
fn forward_references_and_reordered_primary_keys_allow_valid_deferred_writes() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("forward.db")).await?;
        let session = db.connect().await?;
        session
            .execute(
                "CREATE TABLE links(num INTEGER, label TEXT,
            FOREIGN KEY(num,label) REFERENCES REGIONS DEFERRABLE INITIALLY DEFERRED)",
                (),
            )
            .await?;
        session
            .execute(
                "CREATE TABLE regions(name TEXT, code INTEGER, PRIMARY KEY(code,name))",
                (),
            )
            .await?;
        db.write_batch(
            [
                ("INSERT INTO links VALUES(1,'South')", ()),
                ("INSERT INTO regions VALUES('South',1)", ()),
            ],
            0,
        )
        .await?;
        assert!(session
            .execute("DELETE FROM regions WHERE code=1", ())
            .await
            .is_err());
        assert_eq!(number(&session, "SELECT count(*) FROM links").await?, 1);
        assert_eq!(number(&session, "SELECT count(*) FROM regions").await?, 1);
        db.export_sqlite(dir.path().join("verified.sqlite")).await?;
        Ok(())
    })
}

#[test]
fn unrelated_writes_cannot_hide_a_later_parent_change() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("parent-after-counter.db")).await?;
        let mut session = setup(&db, PARTIAL).await?;
        session
            .execute_batch("CREATE TABLE ticks(v INTEGER); INSERT INTO ticks VALUES(0)")
            .await?;
        let tick = "UPDATE ticks SET v=v+1";
        let delete = "DELETE FROM main.[PaReNt] WHERE id=1";
        let repair = "INSERT INTO parent VALUES(1,'new')";
        let result = db
            .write_batch([(tick, ()), (tick, ()), (delete, ()), (repair, ())], 0)
            .await;
        assert!(
            matches!(result, Err(turso::Error::BatchStatementFailed {index:2, ref error, ..}) if matches!(error.as_ref(), turso::Error::Constraint(_))),
            "{result:?}"
        );
        assert!(matches!(
            session
                .execute_batch(format!("{tick}; {tick}; {delete}; {repair}"))
                .await,
            Err(turso::Error::Constraint(_))
        ));
        let tx = session.transaction().await?;
        tx.execute_batch(format!("{tick}; {tick}")).await?;
        let result = tx
            .prepare_cached(format!("{delete} RETURNING id"))
            .await?
            .query_row(())
            .await;
        assert!(matches!(result, Err(turso::Error::Constraint(_))));
        assert!(tx.commit().await.is_err());
        assert_eq!(number(&session, "SELECT v FROM ticks").await?, 0);
        assert_eq!(
            number(&session, "SELECT count(*) FROM parent WHERE name='one'").await?,
            1
        );
        assert_eq!(number(&session, ORPHANS).await?, 0);
        Ok(())
    })
}

#[test]
fn a_cascade_still_checks_other_relationships_after_unrelated_writes() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("cascade.db")).await?;
        let session = setup(
            &db,
            "CREATE TABLE child(id INTEGER PRIMARY KEY REFERENCES parent(id) ON DELETE CASCADE)",
        )
        .await?;
        session
            .execute_batch(
                "CREATE TABLE leaf(k INTEGER REFERENCES child(id));
                 CREATE INDEX subset ON leaf(k) WHERE k>50;
                 INSERT INTO leaf VALUES(1);
                 CREATE TABLE ticks(v INTEGER);",
            )
            .await?;
        // The leaf relationship does not mention the target of the DELETE.
        // The cascade would remove its parent before the attempted repair.
        let result = session
            .execute_batch(
                "INSERT INTO ticks VALUES(1); UPDATE ticks SET v=2;
                 DELETE FROM parent WHERE id=1;
                 INSERT INTO parent VALUES(1,'repaired'); INSERT INTO child VALUES(1);",
            )
            .await;
        assert!(
            matches!(result, Err(turso::Error::Constraint(_))),
            "{result:?}"
        );
        assert_eq!(number(&session, "SELECT count(*) FROM ticks").await?, 0);
        assert_eq!(
            number(&session, "SELECT id FROM parent WHERE name='one'").await?,
            1
        );
        assert_eq!(number(&session, "SELECT id FROM child").await?, 1);
        assert_eq!(number(&session, "SELECT k FROM leaf").await?, 1);
        Ok(())
    })
}

#[test]
fn unrelated_writes_cannot_skip_a_deferred_violation_at_commit() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("deferred-after-counter.db")).await?;
        let mut session = setup(&db, ROWID).await?;
        session
            .execute_batch(
                "CREATE TABLE later(id INTEGER PRIMARY KEY REFERENCES parent(id)
                     DEFERRABLE INITIALLY DEFERRED);
                 INSERT INTO later VALUES(2); CREATE TABLE ticks(v INTEGER);",
            )
            .await?;
        for repair in [false, true] {
            let tx = session.transaction().await?;
            tx.execute("DELETE FROM parent WHERE id=2", ()).await?;
            tx.execute_batch("INSERT INTO ticks VALUES(1); UPDATE ticks SET v=2;")
                .await?;
            if repair {
                tx.execute("INSERT INTO parent VALUES(2,'repaired')", ())
                    .await?;
                tx.commit().await?;
            } else {
                assert!(matches!(
                    tx.commit().await,
                    Err(turso::Error::Constraint(_))
                ));
            }
            assert_eq!(
                number(&session, "SELECT count(*) FROM ticks").await?,
                i64::from(repair)
            );
            assert_eq!(number(&session, "SELECT count(*) FROM parent").await?, 2);
        }
        Ok(())
    })
}

#[test]
fn unrelated_writes_respect_main_and_session_local_triggers() -> Result<()> {
    block_on(async {
        for scope in ["", "TEMP"] {
            let dir = tempfile::tempdir()?;
            let db = Database::open(dir.path().join("trigger-after-counter.db")).await?;
            let session = setup(&db, ROWID).await?;
            session
                .execute_batch(
                    "CREATE TABLE ticks(v INTEGER); INSERT INTO ticks VALUES(0);
                     CREATE TABLE events(id INTEGER)",
                )
                .await?;
            let tick = "UPDATE ticks SET v=v+1";
            // Populate statement caches before adding a trigger. Creating a
            // TEMP trigger does not change the version of the main schema.
            session.execute_batch(format!("{tick}; {tick}")).await?;
            session
                .execute_batch(format!(
                    "CREATE {scope} TRIGGER fire AFTER INSERT ON events
                     BEGIN DELETE FROM parent WHERE id=NEW.id; END;"
                ))
                .await?;
            let result = session
                .execute_batch(format!(
                    "{tick}; INSERT INTO events VALUES(1);
                     INSERT INTO parent VALUES(1,'repaired');"
                ))
                .await;
            assert!(
                matches!(result, Err(turso::Error::Constraint(_))),
                "{scope} {result:?}"
            );
            assert_eq!(number(&session, "SELECT v FROM ticks").await?, 2);
            assert_eq!(number(&session, "SELECT count(*) FROM events").await?, 0);
            assert_eq!(number(&session, ORPHANS).await?, 0);
        }
        Ok(())
    })
}

#[test]
fn new_transactions_recheck_existing_rows_even_with_a_warm_schema() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let db = Database::open(dir.path().join("legacy-rows.db")).await?;
        let mut session = setup(&db, ROWID).await?;
        session
            .execute_batch("CREATE TABLE ticks(v INTEGER); INSERT INTO ticks VALUES(0)")
            .await?;
        let tick = "UPDATE ticks SET v=v+1";
        session.execute_batch(format!("{tick}; {tick}")).await?;
        // Model rows from an earlier client without changing the schema.
        db.connect_native()
            .await?
            .execute_batch("PRAGMA foreign_keys=OFF; INSERT INTO child VALUES(404)")
            .await?;
        let tx = session.transaction().await?;
        let result = tx.execute(tick, ()).await;
        assert!(
            matches!(result, Err(turso::Error::Constraint(_))),
            "{result:?}"
        );
        assert!(tx.commit().await.is_err());
        assert_eq!(number(&session, "SELECT v FROM ticks").await?, 2);
        assert_eq!(number(&session, ORPHANS).await?, 1);
        session
            .execute("DELETE FROM child WHERE id=404", ())
            .await?;
        session.execute(tick, ()).await?;
        assert_eq!(number(&session, "SELECT v FROM ticks").await?, 3);
        Ok(())
    })
}
