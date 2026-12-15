//! Switch journal formats only on a private, standalone copy.

use crate::{
    foreign_keys::ForeignKeys,
    mvcc::{check_mvcc_header, configure_sync, database_path},
    snapshot::{
        check_foreign_keys, check_standalone, private_dir, seal_sqlite, stage_backup, Snapshot,
    },
    Database, Error,
};
use std::{collections::HashMap, fs, path::Path};

const MVCC_META: &str = "__turso_internal_mvcc_meta";
const SEQUENCE_TABLE: &str = "__turso_internal_seq___turso_internal_autoincrement_";

pub(crate) async fn initialize(destination: &Path) -> Result<(), Error> {
    let snapshot = Snapshot::new(destination)?;
    convert(&snapshot.path(), "mvcc").await?;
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
        if let Some(sequences) = inspect_import(&snapshot.path())? {
            // A direct journal mode switch leaves SQLite AUTOINCREMENT
            // tables without Turso's backing sequences. Replay the schema
            // using the engine even if all of these tables are still empty.
            let rebuilt = Snapshot::new(destination)?;
            let original = staged_database(&snapshot.path()).await?;
            vacuum_into(&original, &rebuilt.path()).await?;
            drop(original);
            restore_sequences(&rebuilt.path(), sequences)?;
            snapshot = rebuilt;
        }
        convert(&snapshot.path(), "mvcc").await?;
        snapshot.publish()?;
        Self::open_existing(destination).await
    }

    async fn copy_snapshot(&self, target: &Path) -> Result<(), Error> {
        let _permit = self.settings.gate.enter(false)?;
        vacuum_into(&self.configured().await?, target).await
    }

    /// Make a standalone MVCC backup. Use [`Self::restore`] to preserve it.
    pub async fn backup(&self, destination: impl AsRef<Path>) -> Result<(), Error> {
        let destination = destination.as_ref();
        database_path(destination)?;
        let snapshot = Snapshot::new(destination)?;
        self.copy_snapshot(&snapshot.path()).await?;
        verify_native_backup(&snapshot.path()).await?;
        snapshot.publish()
    }

    /// Check a standalone MVCC backup on a private copy. The .db backup
    /// must be offline with no journals. The original is never opened in Turso.
    pub async fn verify_backup(source: impl AsRef<Path>) -> Result<(), Error> {
        database_path(source.as_ref())?;
        let scratch = private_dir(&std::env::temp_dir())?;
        let copy = scratch.path().join("verify.db");
        stage_backup(source.as_ref(), &copy, [255, 255])?;
        verify_native_backup(&copy).await
    }

    /// Restore an offline MVCC backup to a fresh .db path. Verify the
    /// staged file before publication. Use [`Self::open_existing`] afterwards.
    pub async fn restore(
        source: impl AsRef<Path>,
        destination: impl AsRef<Path>,
    ) -> Result<(), Error> {
        database_path(source.as_ref())?;
        let destination = destination.as_ref();
        database_path(destination)?;
        let snapshot = Snapshot::new(destination)?;
        stage_backup(source.as_ref(), &snapshot.path(), [255, 255])?;
        verify_native_backup(&snapshot.path()).await?;
        snapshot.publish()
    }

    /// Export a committed snapshot for stock SQLite. The live database
    /// and any independent native backups keep their MVCC format.
    pub async fn export_sqlite(&self, destination: impl AsRef<Path>) -> Result<(), Error> {
        let snapshot = Snapshot::new(destination.as_ref())?;
        let target = snapshot.path();
        // Every Turso step, including the journal conversion, needs a UTF-8
        // filename. Copy only a complete, sealed SQLite file across volumes.
        let scratch;
        let output = if target.to_str().is_some() {
            target.clone()
        } else {
            scratch = private_dir(&std::env::temp_dir())?;
            scratch.path().join("copy.db")
        };
        self.copy_snapshot(&output).await?;
        convert(&output, "wal").await?;
        finish_export(&output)?;
        if output != target {
            check_standalone(&output)?;
            fs::copy(output, target)?;
        }
        snapshot.publish()
    }
}

async fn verify_native_backup(path: &Path) -> Result<(), Error> {
    check_mvcc_header(path)?;
    let staged = staged_database(path).await?;
    verify_turso(&staged).await?;
    let references = ForeignKeys::read(&staged).await?.present();
    drop(staged);
    if references {
        // Turso 0.8.4 silently ignores foreign_key_check. Check the exact
        // staged image with SQLite, preserving its native journal format.
        check_standalone(path)?;
        let audit = path.with_file_name("audit.db");
        fs::copy(path, &audit)?;
        convert(&audit, "wal").await?;
        check_foreign_keys(&rusqlite::Connection::open(&audit)?)?;
    }
    check_standalone(path)
}

async fn staged_database(path: &Path) -> Result<turso::Connection, Error> {
    let database = turso::Builder::new_local(database_path(path)?)
        .build()
        .await?;
    let connection = database.connect()?;
    configure_sync(&connection).await?;
    Ok(connection)
}

async fn vacuum_into(connection: &turso::Connection, target: &Path) -> Result<(), Error> {
    // The pinned Turso parser unescapes quoted identifiers in VACUUM
    // INTO but leaves doubled apostrophes in string literals unchanged.
    let filename = identifier(database_path(target)?);
    connection
        .execute(format!("VACUUM INTO {filename}"), ())
        .await?;
    check_standalone(target)
}

async fn convert(path: &Path, mode: &str) -> Result<(), Error> {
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
    // Release the schema read lock held during the journal mode switch.
    drop(connection);
    let connection = staged_database(path).await?;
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

fn inspect_import(path: &Path) -> Result<Option<HashMap<String, i64>>, Error> {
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
    if connection.query_row("PRAGMA encoding", [], |row| row.get::<_, String>(0))? != "UTF-8" {
        return Err(Error::Unsupported("MVCC requires UTF-8 text encoding"));
    }
    if connection
        .prepare(
            "SELECT 1 FROM pragma_table_list t, pragma_table_xinfo(t.name, 'main') c
             WHERE t.schema = 'main' AND t.type = 'table' AND c.hidden IN (2, 3)",
        )?
        .exists([])?
    {
        return Err(Error::Unsupported(
            "generated columns cannot use this MVCC profile",
        ));
    }
    if connection.query_row("PRAGMA auto_vacuum", [], |row| row.get::<_, i64>(0))? != 0 {
        return Err(Error::Unsupported("auto_vacuum databases cannot use MVCC"));
    }
    if !connection.table_exists(Some("main"), "sqlite_sequence")? {
        return Ok(None);
    }
    // sqlite_sequence has no declared column types. Hand-edited counters
    // must not be coerced to a different id during schema replay.
    if connection
        .prepare("SELECT 1 FROM sqlite_sequence WHERE typeof(name) != 'text' OR typeof(seq) != 'integer'")?
        .exists([])?
    {
        return Err(Error::Verification("malformed AUTOINCREMENT counters".into()));
    }
    if connection
        .prepare("SELECT 1 FROM sqlite_sequence GROUP BY name COLLATE NOCASE HAVING count(*) > 1")?
        .exists([])?
    {
        return Err(Error::Verification(
            "ambiguous AUTOINCREMENT counters".into(),
        ));
    }
    let mut statement = connection.prepare("SELECT name, seq FROM sqlite_sequence")?;
    let sequences = statement.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
    Ok(Some(sequences.collect::<rusqlite::Result<_>>()?))
}

pub(crate) fn identifier(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn table_name(connection: &rusqlite::Connection, table: &str) -> rusqlite::Result<String> {
    // sqlite_sequence uses the case-sensitive name in CREATE TABLE, while
    // Turso normalizes backing-table names to lowercase.
    connection.query_row(
        "SELECT name FROM pragma_table_list
         WHERE schema = 'main' AND type = 'table' AND name = ?1 COLLATE NOCASE",
        [table],
        |row| row.get(0),
    )
}

// Replay creates one unused sequence per AUTOINCREMENT table. Seed these
// on the private SQLite copy before enabling MVCC. Turso 0.8.4 setval parses
// dots as schema separators and cannot resolve some quoted identifiers.
fn restore_sequences(path: &Path, mut sequences: HashMap<String, i64>) -> Result<(), Error> {
    let mut connection = rusqlite::Connection::open(path)?;
    let tx = connection.transaction()?;
    for object in internal_objects(&tx)? {
        let table = object
            .strip_prefix(SEQUENCE_TABLE)
            .ok_or(Error::Unsupported("unrecognized Turso storage object"))?;
        if table.contains('.') {
            return Err(Error::Unsupported(
                "Turso cannot allocate AUTOINCREMENT ids for dotted table names",
            ));
        }
        let name = table_name(&tx, table)?;
        // UPDATE of an INTEGER PRIMARY KEY in SQLite need not advance
        // sqlite_sequence. The column can also shadow any rowid spelling.
        let key: String = tx.query_row(
            "SELECT name FROM pragma_table_info(?1, 'main') WHERE pk = 1",
            [&name],
            |row| row.get(0),
        )?;
        let live: Option<i64> = tx.query_row(
            &format!(
                "SELECT max({}) FROM {}",
                identifier(&key),
                identifier(&name)
            ),
            [],
            |row| row.get(0),
        )?;
        let high = sequences
            .remove(&name)
            .unwrap_or_default()
            .max(live.unwrap_or_default());
        if high > 0 {
            let changed = tx.execute(
                &format!(
                    "UPDATE {} SET value = ?1, is_called = 1
                          WHERE value = 1 AND is_called = 0",
                    identifier(&object)
                ),
                [high],
            )?;
            if changed != 1 {
                return Err(Error::Verification("unexpected AUTOINCREMENT state".into()));
            }
        }
    }
    if !sequences.is_empty() {
        return Err(Error::Verification(
            "orphaned AUTOINCREMENT counters".into(),
        ));
    }
    tx.commit()?;
    Ok(())
}

fn finish_export(path: &Path) -> Result<(), Error> {
    let mut connection = rusqlite::Connection::open(path)?;
    let tx = connection.transaction()?;
    for object in internal_objects(&tx)? {
        let quoted = identifier(&object);
        if let Some(table) = object.strip_prefix(SEQUENCE_TABLE) {
            // VACUUM INTO may reset sqlite_sequence to the highest surviving
            // row. Turso keeps the last allocated id in a separate table.
            let high: Option<i64> = tx.query_row(
                &format!("SELECT MAX(value) FROM {quoted} WHERE is_called = 1"),
                [],
                |row| row.get(0),
            )?;
            if let Some(high) = high {
                let name = table_name(&tx, table)?;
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
    seal_sqlite(connection)
}
