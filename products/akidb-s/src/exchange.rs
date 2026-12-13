//! Switch journal formats only on a private, standalone copy.

use crate::{
    snapshot::{check_standalone, private_dir, seal_sqlite, Snapshot},
    turso_preview::{check_mvcc_header, database_path},
    Database, Error,
};
use std::{fs, path::Path};

const MVCC_META: &str = "__turso_internal_mvcc_meta";
const SEQUENCE_TABLE: &str = "__turso_internal_seq___turso_internal_autoincrement_";

pub(crate) async fn initialize(destination: &Path) -> Result<(), Error> {
    let snapshot = Snapshot::new(destination)?;
    convert(&snapshot.path(), "mvcc", &[]).await?;
    snapshot.publish()
}

impl Database {
    /// Import a committed snapshot, including data still in the SQLite WAL.
    /// Conversion runs on a copy. The source stays in its original format.
    pub async fn import_sqlite(
        source: &rusqlite::Connection,
        destination: impl AsRef<Path>,
    ) -> Result<Self, Error> {
        let destination = destination.as_ref();
        database_path(destination)?;
        let mut snapshot = Snapshot::new(destination)?;
        snapshot.copy_sqlite(source)?;
        let sequences = inspect_import(&snapshot.path())?;
        if sequences.is_some() {
            // A direct journal mode switch leaves SQLite AUTOINCREMENT
            // tables without Turso's backing sequences. Replay the schema
            // using the engine even if all of these tables are still empty.
            let rebuilt = Snapshot::new(destination)?;
            let original = staged_database(&snapshot.path()).await?;
            vacuum_into(&original, &rebuilt.path()).await?;
            drop(original);
            snapshot = rebuilt;
        }
        convert(
            &snapshot.path(),
            "mvcc",
            sequences.as_deref().unwrap_or_default(),
        )
        .await?;
        snapshot.publish()?;
        Self::open(destination).await
    }

    /// Make a standalone MVCC backup. Reopen it with [`Self::open`].
    pub async fn backup(&self, destination: impl AsRef<Path>) -> Result<(), Error> {
        let destination = destination.as_ref();
        database_path(destination)?;
        let snapshot = Snapshot::new(destination)?;
        vacuum_into(&self.connect().await?, &snapshot.path()).await?;
        check_mvcc_header(&snapshot.path())?;
        verify_turso(&staged_database(&snapshot.path()).await?).await?;
        snapshot.publish()
    }

    /// Export a committed snapshot for stock SQLite. The live database
    /// and any independent native backups keep their MVCC format.
    pub async fn export_sqlite(&self, destination: impl AsRef<Path>) -> Result<(), Error> {
        let snapshot = Snapshot::new(destination.as_ref())?;
        vacuum_into(&self.connect().await?, &snapshot.path()).await?;
        convert(&snapshot.path(), "wal", &[]).await?;
        finish_export(&snapshot.path())?;
        snapshot.publish()
    }
}

async fn staged_database(path: &Path) -> Result<turso::Connection, Error> {
    let database = turso::Builder::new_local(database_path(path)?)
        .build()
        .await?;
    let connection = database.connect()?;
    connection.execute("PRAGMA synchronous = FULL", ()).await?;
    Ok(connection)
}

async fn vacuum_into(connection: &turso::Connection, target: &Path) -> Result<(), Error> {
    // Turso 0.8.4 requires a literal path. For directories containing a
    // quote, use a private generated name and then copy the sealed file.
    let scratch;
    let output = match target.to_str() {
        Some(name) if !name.contains('\'') => target.to_path_buf(),
        _ => {
            scratch = private_dir(&std::env::temp_dir())?;
            scratch.path().join("copy.db")
        }
    };
    let filename = database_path(&output)?;
    if filename.contains('\'') {
        return Err(Error::Unsupported(
            "Turso requires a quote-free temporary directory",
        ));
    }
    connection
        .execute(format!("VACUUM INTO '{filename}'"), ())
        .await?;
    check_standalone(&output)?;
    if output != target {
        fs::copy(output, target)?;
    }
    Ok(())
}

async fn convert(path: &Path, mode: &str, sequences: &[(String, i64)]) -> Result<(), Error> {
    let connection = staged_database(path).await?;
    let rows = connection.pragma_update("journal_mode", mode).await?;
    if rows
        .first()
        .ok_or(turso::Error::QueryReturnedNoRows)?
        .get::<String>(0)?
        != mode
    {
        return Err(Error::Verification(format!("could not enable {mode}")));
    }
    // Reopen after switching. The previous connection can still own a
    // schema read lock during AUTOINCREMENT sequence initialization.
    drop(connection);
    let connection = staged_database(path).await?;
    for (name, value) in sequences {
        // setval requires a literal name. Preserve the high-water mark even
        // when the last row allocated by SQLite has since been deleted.
        let sql = format!(
            "SELECT setval('__turso_internal_autoincrement_{}', ?1, 1)",
            name.replace('\'', "''")
        );
        let mut result = connection.query(&sql, [*value]).await?;
        let row = result
            .next()
            .await?
            .ok_or(turso::Error::QueryReturnedNoRows)?;
        if row.get::<i64>(0)? != *value || result.next().await?.is_some() {
            return Err(Error::Verification(
                "could not restore AUTOINCREMENT".into(),
            ));
        }
    }
    let mut checkpoint = connection
        .query("PRAGMA wal_checkpoint(TRUNCATE)", ())
        .await?;
    let result = checkpoint
        .next()
        .await?
        .ok_or(turso::Error::QueryReturnedNoRows)?;
    if result.get::<i64>(0)? != 0 {
        return Err(Error::Busy);
    }
    while checkpoint.next().await?.is_some() {}
    verify_turso(&connection).await
}

async fn verify_turso(connection: &turso::Connection) -> Result<(), Error> {
    let integrity = connection
        .prepare("PRAGMA integrity_check")
        .await?
        .query_row(())
        .await?;
    let message: String = integrity.get(0)?;
    if message != "ok" {
        return Err(Error::Verification(message));
    }
    Ok(())
}

fn internal_objects(connection: &rusqlite::Connection) -> rusqlite::Result<Vec<String>> {
    let mut statement = connection
        .prepare("SELECT name FROM sqlite_schema WHERE lower(name) GLOB '__turso_internal_*'")?;
    let names = statement.query_map([], |row| row.get(0))?;
    names.collect()
}

fn check_foreign_keys(connection: &rusqlite::Connection) -> Result<(), Error> {
    let mut check = connection.prepare("PRAGMA foreign_key_check")?;
    if check.exists([])? {
        return Err(Error::Verification("foreign key violation".into()));
    }
    Ok(())
}

fn inspect_import(path: &Path) -> Result<Option<Vec<(String, i64)>>, Error> {
    let connection = rusqlite::Connection::open(path)?;
    if !internal_objects(&connection)?.is_empty() {
        return Err(Error::Unsupported(
            "the __turso_internal_ namespace is reserved",
        ));
    }
    let unsupported: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_list
          WHERE schema = 'main' AND (wr = 1 OR type = 'virtual'))",
        [],
        |row| row.get(0),
    )?;
    if unsupported {
        return Err(Error::Unsupported(
            "virtual and WITHOUT ROWID tables cannot use MVCC",
        ));
    }
    if connection.query_row("PRAGMA auto_vacuum", [], |row| row.get::<_, i64>(0))? != 0 {
        return Err(Error::Unsupported("auto_vacuum databases cannot use MVCC"));
    }
    check_foreign_keys(&connection)?;
    if !connection.table_exists(Some("main"), "sqlite_sequence")? {
        return Ok(None);
    }
    if connection
        .prepare("SELECT 1 FROM sqlite_sequence GROUP BY name COLLATE NOCASE HAVING count(*) > 1")?
        .exists([])?
    {
        return Err(Error::Verification(
            "ambiguous AUTOINCREMENT counters".into(),
        ));
    }
    let mut statement =
        connection.prepare("SELECT name, seq FROM sqlite_sequence WHERE seq > 0")?;
    let sequences = statement.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
    Ok(Some(sequences.collect::<rusqlite::Result<_>>()?))
}

fn finish_export(path: &Path) -> Result<(), Error> {
    let mut connection = rusqlite::Connection::open(path)?;
    let tx = connection.transaction()?;
    for object in internal_objects(&tx)? {
        let quoted = format!("\"{}\"", object.replace('"', "\"\""));
        if let Some(table) = object.strip_prefix(SEQUENCE_TABLE) {
            // VACUUM INTO may reset sqlite_sequence to the highest surviving
            // row. Turso keeps the last allocated id in a separate table.
            let high: Option<i64> = tx.query_row(
                &format!("SELECT MAX(value) FROM {quoted} WHERE is_called = 1"),
                [],
                |row| row.get(0),
            )?;
            if let Some(high) = high {
                // SQLite matches sqlite_sequence by the case-sensitive name in
                // CREATE TABLE. Turso normalizes the catalog name to lowercase.
                let name: String = tx.query_row(
                    "SELECT name FROM pragma_table_list
                     WHERE schema = 'main' AND type = 'table' AND name = ?1 COLLATE NOCASE",
                    [table],
                    |row| row.get(0),
                )?;
                let counter: Option<i64> = tx.query_row(
                    "SELECT max(seq) FROM sqlite_sequence WHERE name = ?1 COLLATE NOCASE",
                    [&name],
                    |row| row.get(0),
                )?;
                tx.execute(
                    "DELETE FROM sqlite_sequence WHERE name = ?1 COLLATE NOCASE",
                    [&name],
                )?;
                tx.execute(
                    "INSERT INTO sqlite_sequence (name, seq) VALUES (?1, ?2)",
                    (&name, high.max(counter.unwrap_or_default())),
                )?;
            }
        } else if object != MVCC_META {
            return Err(Error::Unsupported("unrecognized Turso storage object"));
        }
        tx.execute(&format!("DROP TABLE {quoted}"), [])?;
    }
    tx.commit()?;
    check_foreign_keys(&connection)?;
    seal_sqlite(connection)
}
