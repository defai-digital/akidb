use akidb_s::{backup, open, rusqlite};
#[cfg(feature = "mvcc")]
use akidb_s::{Database, Error};
use anyhow::{ensure, Result};
#[cfg(feature = "mvcc")]
use futures_executor::block_on;
use std::path::Path;

fn read_only(path: &Path) -> Result<rusqlite::Connection> {
    for suffix in ["-wal", "-shm", "-journal", "-log"] {
        let mut companion = path.as_os_str().to_owned();
        companion.push(suffix);
        assert!(!Path::new(&companion).exists());
    }
    let c =
        rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    assert_eq!(
        c.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))?,
        "ok"
    );
    assert!(!c.prepare("PRAGMA foreign_key_check")?.exists([])?);
    Ok(c)
}

const BROKEN_REFERENCES: &str = r#"
    PRAGMA foreign_keys = OFF;
    CREATE TABLE "Parent records"(
        region TEXT COLLATE NOCASE, code INTEGER, UNIQUE(region, code));
    CREATE TABLE "Child's records"(
        location TEXT, owner INTEGER,
        FOREIGN KEY(location, owner) REFERENCES "Parent records"(region, code)
            ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED);
    INSERT INTO "Parent records" VALUES ('North', 1);
    INSERT INTO "Child's records" VALUES ('NORTH', 1), ('South', NULL), ('West', 2);
    PRAGMA foreign_keys = ON;
"#;

#[test]
fn sqlite_backup_rejects_orphans_without_publishing_or_changing_the_source() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let source = open(dir.path().join("source.sqlite"))?;
    source.execute_batch(BROKEN_REFERENCES)?;
    let snapshot = dir.path().join("copy.sqlite");
    assert!(matches!(
        backup(&source, &snapshot),
        Err(akidb_s::Error::Verification(message)) if message.contains("foreign key")
    ));
    assert!(!snapshot.exists());
    assert!(source.prepare("PRAGMA foreign_key_check")?.exists([])?);
    source.execute(r#"INSERT INTO "Parent records" VALUES ('West', 2)"#, [])?;
    backup(&source, &snapshot)?;
    let copy = read_only(&snapshot)?;
    assert_eq!(
        copy.query_row(r#"SELECT COUNT(*) FROM "Child's records""#, [], |r| r
            .get::<_, i64>(0))?,
        3
    );
    Ok(())
}

#[cfg(all(feature = "mvcc", target_os = "linux"))]
#[test]
fn sqlite_export_to_a_non_utf8_directory_converts_before_copying() -> Result<()> {
    use std::{ffi::OsStr, os::unix::ffi::OsStrExt};

    block_on(async {
        let dir = tempfile::tempdir()?;
        let folder = dir.path().join(OsStr::from_bytes(b"export-\xff"));
        std::fs::create_dir(&folder)?;
        let db = Database::open(dir.path().join("app.db")).await?;
        db.connect()
            .await?
            .execute_batch("CREATE TABLE data(v INTEGER); INSERT INTO data VALUES(42)")
            .await?;
        let path = folder.join("copy.sqlite");
        db.export_sqlite(&path).await?;
        assert_eq!(
            read_only(&path)?.query_row("SELECT v FROM data", [], |row| row.get::<_, i64>(0))?,
            42
        );
        assert!(db.export_sqlite(&path).await.is_err());
        assert_eq!(std::fs::read_dir(&folder)?.count(), 1);
        Ok(())
    })
}

#[cfg(feature = "mvcc")]
#[test]
fn mvcc_backup_verifies_references_on_the_snapshot_before_publication() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let source = Database::open(dir.path().join("source.db")).await?;
        // Simulate inconsistent data from an earlier application.
        let session = source.connect_native().await?;
        session.execute_batch(BROKEN_REFERENCES).await?;
        let snapshot = dir.path().join("copy.db");
        let export = dir.path().join("export.sqlite");
        for result in [
            source.backup(&snapshot).await,
            source.export_sqlite(&export).await,
        ] {
            assert!(
                matches!(&result, Err(Error::Verification(s)) if s.contains("foreign key")),
                "{result:?}"
            );
        }
        assert!(!snapshot.exists() && !export.exists());
        let query = r#"SELECT COUNT(*) FROM "Child's records" WHERE location='West'"#;
        assert_eq!(
            session
                .prepare(query)
                .await?
                .query_row(())
                .await?
                .get::<i64>(0)?,
            1
        );
        session
            .execute(r#"INSERT INTO "Parent records" VALUES ('West', 2)"#, ())
            .await?;
        source.backup(&snapshot).await?;
        let restored = Database::open(&snapshot).await?;
        restored.export_sqlite(&export).await?;
        let copy = read_only(&export)?;
        assert_eq!(
            copy.query_row(r#"SELECT COUNT(*) FROM "Child's records""#, [], |r| r
                .get::<_, i64>(0))?,
            3
        );
        Ok(())
    })
}

#[test]
fn sqlite_backup_is_a_single_main_database_even_with_attached_and_temp_tables() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = open(dir.path().join("main.db"))?;
    db.execute_batch(
        "ATTACH ':memory:' AS other;
        CREATE TABLE other.separate(i INTEGER);
        CREATE TEMP TABLE session_only(i INTEGER);
        CREATE TABLE main.kept(i INTEGER);
        INSERT INTO main.kept VALUES(42);",
    )?;
    let snapshot = dir.path().join("standalone.sqlite");
    backup(&db, &snapshot)?;
    let restored = read_only(&snapshot)?;
    assert_eq!(
        restored.query_row("SELECT i FROM kept", [], |row| row.get::<_, i64>(0))?,
        42
    );
    assert!(!restored.table_exists(None, "session_only")?);
    assert!(!restored.table_exists(None, "separate")?);
    Ok(())
}

#[test]
fn sqlite_specific_schemas_remain_usable_and_are_never_partially_imported() -> Result<()> {
    let mut schemas = vec![
        (
            "CREATE TABLE t(a INTEGER,b AS(a*3) VIRTUAL)",
            "INSERT INTO t VALUES(7)",
            "SELECT b FROM t",
            21,
        ),
        (
            "CREATE TABLE t(a INTEGER,b AS(a*2) STORED)",
            "INSERT INTO t VALUES(7)",
            "SELECT b FROM t",
            14,
        ),
        (
            "PRAGMA encoding='UTF-16le'; CREATE TABLE t(a TEXT)",
            "INSERT INTO t VALUES('測試')",
            "SELECT length(a) FROM t",
            2,
        ),
        (
            "PRAGMA auto_vacuum=FULL; CREATE TABLE t(a INT)",
            "INSERT INTO t VALUES(5)",
            "SELECT a FROM t",
            5,
        ),
        (
            "CREATE TABLE t(k TEXT PRIMARY KEY) WITHOUT ROWID",
            "INSERT INTO t VALUES('abc')",
            "SELECT length(k) FROM t",
            3,
        ),
    ];
    if cfg!(feature = "bundled") {
        schemas.extend([
            (
                "CREATE VIRTUAL TABLE t USING fts5(body)",
                "INSERT INTO t VALUES('local search')",
                "SELECT count(*) FROM t WHERE t MATCH 'search'",
                1,
            ),
            (
                "CREATE VIRTUAL TABLE t USING rtree(id,lo,hi)",
                "INSERT INTO t VALUES(3,1,5)",
                "SELECT id FROM t WHERE hi>=2 AND lo<=2",
                3,
            ),
        ]);
    }
    for (ddl, insert, query, expected) in schemas {
        let dir = tempfile::tempdir()?;
        let db = rusqlite::Connection::open(dir.path().join("source.sqlite"))?;
        db.execute_batch(ddl)?;
        db.execute(insert, [])?;
        let snap = dir.path().join("saved.sqlite");
        backup(&db, &snap)?;
        #[cfg(feature = "mvcc")]
        {
            let path = dir.path().join("rejected.db");
            let failure = block_on(Database::import_sqlite(&db, &path)).unwrap_err();
            ensure!(
                matches!(failure, Error::Unsupported(_)),
                "{ddl} gave {failure}"
            );
            assert!(!path.exists());
        }
        for conn in [&db, &read_only(&snap)?] {
            let result: i64 = conn.query_row(query, [], |row| row.get(0))?;
            ensure!(result == expected, "{ddl} gave {result}");
        }
    }
    Ok(())
}

#[cfg(feature = "mvcc")]
#[test]
fn schema_and_enforcement_survive_import_backup_and_export() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let source = open(dir.path().join("app.sqlite"))?;
        source.execute_batch(
            "PRAGMA user_version = 7; PRAGMA application_id = -15;
             CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT COLLATE NOCASE UNIQUE) STRICT;
             CREATE TABLE posts(id INTEGER PRIMARY KEY AUTOINCREMENT,
               owner INTEGER REFERENCES users(id) ON DELETE CASCADE, title TEXT NOT NULL);
             CREATE INDEX by_owner ON posts(owner) WHERE owner IS NOT NULL;
             CREATE VIEW feed AS SELECT u.name, p.title FROM users u JOIN posts p ON u.id=p.owner;
             CREATE TRIGGER reject_empty BEFORE INSERT ON posts WHEN new.title=''
               BEGIN SELECT RAISE(ABORT,'empty title'); END;
             INSERT INTO users VALUES(1,'Alice');
             INSERT INTO posts(owner,title) VALUES(1,'first');",
        )?;
        let db = Database::import_sqlite(&source, dir.path().join("native.db")).await?;
        let good = "INSERT INTO posts(owner,title) VALUES(1,'second')";
        let rejected = [
            "INSERT INTO posts(owner,title) VALUES(1,'')",
            "INSERT INTO posts(owner,title) VALUES(2,'orphan')",
            "INSERT INTO users VALUES(2,'ALICE')",
            "INSERT INTO users VALUES(3,x'00')",
        ];
        for sql in rejected {
            ensure!(
                db.write_batch([(sql, ())], 0).await.is_err(),
                "accepted {sql}"
            );
        }
        db.write_batch([(good, ())], 0).await?;
        let native = dir.path().join("restored.db");
        db.backup(&native).await?;
        let restored = Database::open(native).await?;
        let out = dir.path().join("out.sqlite");
        restored.export_sqlite(&out).await?;
        drop(read_only(&out)?);
        let stock = open(out)?;
        for sql in rejected {
            ensure!(stock.execute(sql, []).is_err(), "accepted {sql}");
        }
        let n = |sql: &str| stock.query_row(sql, [], |r| r.get::<_, i64>(0));
        assert_eq!(n("PRAGMA application_id")?, -15);
        assert_eq!(n("PRAGMA user_version")?, 7);
        assert_eq!(n("SELECT count(*) FROM feed WHERE name='Alice'")?, 2);
        assert_eq!(
            n("SELECT count(*) FROM posts INDEXED BY by_owner WHERE owner IS NOT NULL")?,
            2
        );
        stock.execute("DELETE FROM users", [])?;
        assert_eq!(n("SELECT count(*) FROM posts")?, 0);
        assert_eq!(
            source.query_row("SELECT count(*) FROM posts", [], |r| r.get::<_, i64>(0))?,
            1
        );
        Ok(())
    })
}

#[cfg(feature = "mvcc")]
#[test]
fn overflow_pages_and_sparse_rowids_round_trip_across_page_sizes() -> Result<()> {
    for page in [512, 1024, 2048, 4096, 8192, 16384, 32768, 65536] {
        let dir = tempfile::tempdir()?;
        let mut src = rusqlite::Connection::open(dir.path().join("original.sqlite"))?;
        src.pragma_update(None, "page_size", page)?;
        src.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
             CREATE TABLE data(label TEXT UNIQUE, payload BLOB, price REAL, note TEXT);
             CREATE INDEX by_price ON data(price);",
        )?;
        assert_eq!(
            src.query_row("PRAGMA page_size", [], |r| r.get::<_, i32>(0))?,
            page
        );
        let tx = src.transaction()?;
        for i in 0..24_i64 {
            let payload: Vec<_> = (0..(i * 3151)).map(|j| (i + 31 * j) as u8).collect();
            tx.execute(
                "INSERT INTO data(rowid,label,payload,price,note) VALUES(?1,?2,?3,?4,?5)",
                (
                    i * 901 - 9,
                    format!("行{i}🍉"),
                    payload,
                    i as f64 / 301.0,
                    (i % 2 == 0).then_some("a\0b"),
                ),
            )?;
        }
        tx.commit()?;
        let sqlite = dir.path().join("backup.sqlite");
        let restored_sqlite = dir.path().join("restored.sqlite");
        backup(&src, &sqlite)?;
        akidb_s::verify_backup(&sqlite)?;
        akidb_s::restore(&sqlite, &restored_sqlite)?;
        let input = akidb_s::open_existing(&restored_sqlite)?;
        assert_eq!(
            input.query_row("PRAGMA page_size", [], |r| r.get::<_, i32>(0))?,
            page
        );
        let db = block_on(Database::import_sqlite(
            &input,
            dir.path().join("native.db"),
        ))?;
        let copied = dir.path().join("copy.db");
        block_on(db.backup(&copied))?;
        let destination = dir.path().join("restored.db");
        block_on(Database::verify_backup(&copied))?;
        block_on(Database::restore(&copied, &destination))?;
        let restored = block_on(Database::open_existing(&destination))?;
        let export = dir.path().join("returned.sqlite");
        block_on(restored.export_sqlite(&export))?;
        drop(read_only(&export)?);
        src.execute("ATTACH ?1 AS returned", [export.to_str().unwrap()])?;
        for (a, b) in [("main", "returned"), ("returned", "main")] {
            let sql = format!("SELECT rowid,* FROM {a}.data EXCEPT SELECT rowid,* FROM {b}.data");
            ensure!(
                !src.prepare(&sql)?.exists([])?,
                "unequal data for page size {page}"
            );
        }
    }
    Ok(())
}

#[cfg(feature = "mvcc")]
#[test]
fn empty_zero_and_malformed_autoincrement_counters_are_distinct() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let source = open(dir.path().join("empty.sqlite"))?;
        source.execute("CREATE TABLE Foo(id INTEGER PRIMARY KEY AUTOINCREMENT)", [])?;
        let empty = Database::import_sqlite(&source, dir.path().join("empty.db")).await?;
        let insert = "INSERT INTO Foo DEFAULT VALUES";
        let result = empty
            .write_batch([("INSERT INTO Foo DEFAULT VALUES RETURNING id", ())], 0)
            .await?;
        assert_eq!(result[0].rows()[0].get::<i64>(0)?, 1);

        source.execute_batch("INSERT INTO Foo VALUES(0); DELETE FROM Foo;")?;
        let zero = Database::import_sqlite(&source, dir.path().join("zero.db")).await?;
        let out = dir.path().join("zero.sqlite");
        zero.export_sqlite(&out).await?;
        let stock = open(out)?;
        assert_eq!(
            stock.query_row(
                "SELECT seq FROM sqlite_sequence WHERE name='Foo'",
                [],
                |r| r.get::<_, i64>(0)
            )?,
            0
        );
        stock.execute(insert, [])?;
        assert_eq!(stock.last_insert_rowid(), 1);

        for update in [
            "seq=NULL",
            "seq='bad'",
            "seq=x'01'",
            "seq=1.5",
            "name=NULL",
            "name='FOO'",
        ] {
            source.execute(&format!("UPDATE sqlite_sequence SET {update}"), [])?;
            let destination = dir.path().join("invalid.db");
            let error = Database::import_sqlite(&source, &destination)
                .await
                .unwrap_err();
            ensure!(
                matches!(error, Error::Verification(_)),
                "{update} gave {error}"
            );
            assert!(!destination.exists());
            source.execute("UPDATE sqlite_sequence SET name='Foo',seq=0", [])?;
        }
        Ok(())
    })
}

#[cfg(feature = "mvcc")]
#[test]
fn indexed_wal_records_and_deleted_ids_survive_the_complete_exchange() -> Result<()> {
    let count = match std::env::var("AKIDB_S_VOLUME_ROWS") {
        Ok(s) => s.parse::<i64>()?,
        Err(std::env::VarError::NotPresent) => 256,
        Err(e) => return Err(e.into()),
    };
    ensure!((1..=50_000).contains(&count));
    let dir = tempfile::tempdir()?;
    let mut original = open(dir.path().join("live.sqlite"))?;
    original.execute_batch(
        "PRAGMA wal_autocheckpoint=0;
         PRAGMA application_id=8824; PRAGMA user_version=12;
         CREATE TABLE Article(id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT UNIQUE, data BLOB, price REAL, large INTEGER, note TEXT);
         CREATE INDEX by_price ON Article(price);
         CREATE TABLE links(id INTEGER PRIMARY KEY, parent INTEGER REFERENCES Article(id));
         CREATE VIEW titles AS SELECT title FROM Article;",
    )?;
    let tx = original.transaction()?;
    {
        let mut article = tx.prepare("INSERT INTO Article VALUES(?1,?2,?3,?4,?5,?6)")?;
        let mut link = tx.prepare("INSERT INTO links VALUES(?1,?1)")?;
        for n in 1..=count {
            let bytes: Vec<u8> = (0..(n * 17 % 9000)).map(|i| (i * 31 + n) as u8).collect();
            article.execute((
                n,
                format!("中文🍉-{n}-'↔"),
                bytes,
                n as f64 / 301.0,
                i64::MIN + n,
                (n % 2 == 0).then_some("a\0b"),
            ))?;
            link.execute([n])?;
        }
    }
    tx.execute("INSERT INTO Article(id) VALUES(?1)", [count + 700])?;
    tx.execute("DELETE FROM Article WHERE id=?1", [count + 700])?;
    tx.commit()?;

    let db = block_on(Database::import_sqlite(
        &original,
        dir.path().join("import.db"),
    ))?;
    let copy = dir.path().join("copy.db");
    block_on(db.backup(&copy))?;
    let restored = block_on(Database::open(copy))?;
    let export = dir.path().join("export.sqlite");
    block_on(restored.export_sqlite(&export))?;
    let check = read_only(&export)?;
    assert_eq!(
        check.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))?,
        12
    );
    assert_eq!(
        check.query_row("PRAGMA application_id", [], |r| r.get::<_, i64>(0))?,
        8824
    );
    drop(check);
    original.execute("ATTACH ?1 AS returned", [export.to_str().unwrap()])?;
    for table in ["Article", "links", "titles"] {
        for (a, b) in [("main", "returned"), ("returned", "main")] {
            let sql = format!("SELECT * FROM {a}.{table} EXCEPT SELECT * FROM {b}.{table}");
            ensure!(!original.prepare(&sql)?.exists([])?, "unequal {table} data");
        }
    }
    original.execute("INSERT INTO returned.Article(title) VALUES('next')", [])?;
    assert_eq!(original.last_insert_rowid(), count + 701);
    Ok(())
}

#[cfg(feature = "mvcc")]
#[test]
fn mvcc_restore_rejects_a_native_snapshot_with_orphan_rows() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let source = Database::open(dir.path().join("source.db")).await?;
        let raw = source.connect_native().await?;
        raw.execute_batch(BROKEN_REFERENCES).await?;
        // Older tools could produce a native backup without this audit.
        let vacuum = dir.path().join("vacuum.db");
        let archive = dir.path().join("unverified.db");
        let dest = dir.path().join("restore.db");
        let filename = vacuum.to_str().unwrap().replace('"', "\"\"");
        raw.execute(format!("VACUUM INTO \"{filename}\""), ())
            .await?;
        // VACUUM can leave empty journals in its staging directory.
        for ext in ["db-wal", "db-log"] {
            let sidecar = vacuum.with_extension(ext);
            if sidecar.try_exists()? {
                assert_eq!(sidecar.metadata()?.len(), 0);
            }
        }
        std::fs::copy(&vacuum, &archive)?;
        let before = std::fs::read(&archive)?;
        for result in [
            Database::verify_backup(&archive).await,
            Database::restore(&archive, &dest).await,
        ] {
            assert!(
                matches!(&result, Err(Error::Verification(detail)) if detail.contains("foreign key")),
                "{result:?}"
            );
        }
        assert!(!dest.exists());
        assert_eq!(std::fs::read(&archive)?, before);
        Ok(())
    })
}
