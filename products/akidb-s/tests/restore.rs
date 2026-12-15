//! Restore always consumes an offline snapshot through a private copy.
use akidb_s::{backup, open, open_existing, restore, rusqlite, verify_backup};
use anyhow::Result;
use std::{fs, path::Path};

#[cfg(feature = "mvcc")]
use {akidb_s::Database, futures_executor::block_on};

const SETUP: &str = "CREATE TABLE p(id INTEGER PRIMARY KEY);
    CREATE TABLE c(owner INTEGER REFERENCES p(id), value BLOB);
    INSERT INTO p VALUES(1);
    INSERT INTO c VALUES(1,x'00FF');";
const READ: &str = "SELECT value FROM c JOIN p ON c.owner=p.id";

#[test]
fn existing_only_never_initializes_missing_or_empty_files() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("missing.db");
    let reject = || {
        assert!(open_existing(&path).is_err());
        #[cfg(feature = "mvcc")]
        assert!(block_on(Database::open_existing(&path)).is_err());
    };
    reject();
    assert_eq!(dir.path().read_dir()?.count(), 0);
    for bytes in [&[][..], &[5_u8; 8], &[9_u8; 511]] {
        fs::write(&path, bytes)?;
        reject();
        assert_eq!(fs::read(&path)?, bytes);
        assert_eq!(dir.path().read_dir()?.count(), 1);
    }
    Ok(())
}

#[test]
fn snapshot_destinations_cannot_be_journals_of_the_existing_database() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let database = dir.path().join("offline.sqlite");
    let source = rusqlite::Connection::open_in_memory()?;
    source.execute_batch(SETUP)?;
    backup(&source, &database)?;
    for suffix in ["-wal", "-shm", "-journal", "-log"] {
        let journal = dir.path().join(format!("offline.sqlite{suffix}"));
        assert!(
            restore(&database, &journal).is_err(),
            "restored onto {suffix}"
        );
        assert!(
            backup(&source, &journal).is_err(),
            "backed up onto {suffix}"
        );
        assert!(!journal.exists());
        verify_backup(&database)?;
    }
    Ok(())
}

#[test]
fn sqlite_verified_restore_is_independent_and_never_clobbers() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let source = dir.path().join("input.sqlite");
    let db = open(&source)?;
    db.execute_batch(SETUP)?;
    let copy = dir.path().join("O'Brien 資料.sqlite");
    let dest = dir.path().join("new.sqlite");
    backup(&db, &copy)?;
    let before = fs::read(&copy)?;
    db.execute("DELETE FROM c", [])?;
    verify_backup(&copy)?;
    restore(&copy, &dest)?;
    assert_eq!(fs::read(&dest)?, before);
    let restored = open_existing(&dest)?;
    assert_eq!(
        restored.query_row(READ, [], |r| r.get::<_, Vec<u8>>(0))?,
        [0, 255]
    );
    assert!(restored.execute("DELETE FROM p", []).is_err());
    restored.execute("INSERT INTO p VALUES(2)", [])?;
    drop(restored);
    assert!(restore(&copy, &dest).is_err());
    assert!(restore(&copy, &copy).is_err());
    let count: i64 = open_existing(&dest)?.query_row("SELECT count(*) FROM p", [], |r| r.get(0))?;
    assert_eq!(count, 2);
    assert_eq!(fs::read(&copy)?, before);
    assert!(!copy.with_extension("sqlite-wal").exists());
    Ok(())
}

#[test]
fn sqlite_rejects_orphans_and_live_wal_files_before_restore() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let source = dir.path().join("source.sqlite");
    let dest = dir.path().join("restore.sqlite");
    let db = rusqlite::Connection::open(&source)?;
    db.execute_batch("PRAGMA foreign_keys=OFF")?;
    db.execute_batch(SETUP)?;
    db.execute("DELETE FROM p", [])?;
    drop(db);
    let before = fs::read(&source)?;
    assert!(matches!(
        verify_backup(&source),
        Err(akidb_s::Error::Verification(_))
    ));
    assert!(restore(&source, &dest).is_err());
    assert!(!dest.exists());
    assert_eq!(fs::read(&source)?, before);
    let db = open(&source)?;
    db.execute("INSERT INTO p VALUES(1)", [])?;
    assert!(restore(&source, &dest).is_err());
    drop(db);
    // Clean shutdown can leave no sidecars but the header still says WAL.
    assert!(verify_backup(&source).is_err());
    assert!(restore(&source, &dest).is_err());
    assert!(!dest.exists());
    Ok(())
}

fn damaged_inputs(
    source: &Path,
    verify: impl Fn(&Path) -> bool,
    attempt: impl Fn(&Path, &Path) -> bool,
) -> Result<()> {
    let dir = source.parent().unwrap();
    let destination = dir.join("new.db");
    let original = fs::read(source)?;
    let permissions = fs::metadata(source)?.permissions();
    let mut readonly = permissions.clone();
    readonly.set_readonly(true);
    fs::set_permissions(source, readonly)?;
    assert!(verify(source));
    assert!(attempt(source, &destination));
    assert!(!fs::metadata(&destination)?.permissions().readonly());
    fs::remove_file(&destination)?;
    fs::set_permissions(source, permissions)?;
    assert!(verify(source));
    for suffix in ["-wal", "-shm", "-log", "-journal"] {
        for file in [source, destination.as_path()] {
            let journal = dir.join(format!(
                "{}{suffix}",
                file.file_name().unwrap().to_str().unwrap()
            ));
            fs::write(&journal, b"recover me")?;
            if file == source {
                assert!(!verify(source));
            }
            assert!(!attempt(source, &destination));
            assert!(!destination.exists());
            assert_eq!(fs::read(&journal)?, b"recover me");
            fs::remove_file(journal)?;
        }
    }
    let alias = dir.join("alias.db");
    fs::hard_link(source, &alias)?;
    assert!(!attempt(&alias, &destination));
    assert!(!verify(source));
    fs::remove_file(&alias)?;
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(source, &alias)?;
        assert!(!attempt(&alias, &destination));
        fs::remove_file(&alias)?;
    }
    let broken = dir.join("broken.db");
    for len in [0, 100, 511, original.len() - 1, original.len() / 2] {
        fs::write(&broken, &original[..len])?;
        assert!(!verify(&broken), "accepted {len} bytes");
        assert!(!attempt(&broken, &destination));
        assert!(!destination.exists());
        assert_eq!(fs::read(&broken)?, &original[..len]);
    }
    // A whole trailing page still passes the page-alignment check.
    let mut extra = original.clone();
    let page_size = match u16::from_be_bytes([original[16], original[17]]) {
        1 => 65536,
        size => usize::from(size),
    };
    extra.resize(extra.len() + page_size, 0);
    fs::write(&broken, &extra)?;
    assert!(!verify(&broken), "accepted an extra page");
    assert!(!attempt(&broken, &destination));
    assert!(!destination.exists());
    assert_eq!(fs::read(&broken)?, extra);
    for offset in [0, 16, 18, 19] {
        let mut bytes = original.clone();
        bytes[offset] = 7;
        fs::write(&broken, &bytes)?;
        assert!(!attempt(&broken, &destination));
        assert!(!destination.exists());
        assert_eq!(fs::read(&broken)?, bytes);
    }
    assert_eq!(fs::read(source)?, original);
    assert!(verify(source));
    Ok(())
}

#[test]
fn sqlite_restore_is_fail_closed_and_preserves_journals() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = rusqlite::Connection::open_in_memory()?;
    db.execute_batch(SETUP)?;
    let source = dir.path().join("source.db");
    backup(&db, &source)?;
    damaged_inputs(
        &source,
        |path| verify_backup(path).is_ok(),
        |from, to| restore(from, to).is_ok(),
    )?;
    #[cfg(feature = "mvcc")]
    {
        assert!(block_on(Database::verify_backup(&source)).is_err());
        assert!(block_on(Database::restore(&source, dir.path().join("other.db"))).is_err());
        assert!(!dir.path().join("other.db").exists());
    }
    Ok(())
}

#[cfg(feature = "mvcc")]
#[test]
fn mvcc_verified_restore_reopens_with_checks_and_preserves_source() -> Result<()> {
    block_on(async {
        let dir = tempfile::tempdir()?;
        let in_use = dir.path().join("live.db");
        let source = dir.path().join("offline.db");
        let dest = dir.path().join("new.db");
        let db = Database::open(&in_use).await?;
        let session = db.connect().await?;
        session.execute_batch(SETUP).await?;
        db.backup(&source).await?;
        // The native driver replaces the extension with db-log. A different
        // extension would make an adjacent logical log ambiguous.
        let renamed = dir.path().join("renamed.sqlite");
        fs::copy(&source, &renamed)?;
        fs::write(dir.path().join("renamed.db-log"), b"pending")?;
        assert!(Database::verify_backup(&renamed).await.is_err());
        assert!(Database::restore(&renamed, &dest).await.is_err());
        assert!(!dest.exists());
        session.execute("DELETE FROM c", ()).await?;
        let before = fs::read(&source)?;
        assert!(Database::verify_backup(&in_use).await.is_err());
        assert!(verify_backup(&source).is_err());
        assert!(restore(&source, &dest).is_err());
        assert!(!dest.exists());
        Database::verify_backup(&source).await?;
        Database::restore(&source, &dest).await?;
        assert!(Database::restore(&source, &dest).await.is_err());
        let copy = Database::open_existing(&dest).await?;
        let c = copy.connect().await?;
        assert_eq!(
            c.prepare(READ)
                .await?
                .query_row(())
                .await?
                .get::<Vec<u8>>(0)?,
            [0, 255]
        );
        assert!(c.execute("DELETE FROM p", ()).await.is_err());
        c.execute("INSERT INTO p VALUES(2)", ()).await?;
        drop((copy, c));
        let db = Database::open_existing(&dest).await?;
        let count = db
            .connect()
            .await?
            .prepare("SELECT count(*) FROM p")
            .await?
            .query_row(())
            .await?
            .get::<i64>(0)?;
        assert_eq!(count, 2);
        assert_eq!(fs::read(&source)?, before);
        assert!(!source.with_extension("db-log").exists());
        Ok(())
    })
}

#[cfg(feature = "mvcc")]
#[test]
fn mvcc_restore_is_fail_closed_and_preserves_journals() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let source = dir.path().join("offline.db");
    block_on(async {
        let db = Database::open(dir.path().join("live.db")).await?;
        db.connect().await?.execute_batch(SETUP).await?;
        db.backup(&source).await
    })?;
    damaged_inputs(
        &source,
        |path| block_on(Database::verify_backup(path)).is_ok(),
        |from, to| block_on(Database::restore(from, to)).is_ok(),
    )
}
