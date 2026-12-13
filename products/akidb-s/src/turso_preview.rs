//! In-process Turso MVCC backend. Each connection owns its transaction state.

use crate::{exchange::initialize, Error};
use std::{
    fs,
    io::{ErrorKind, Read},
    path::Path,
    time::Duration,
};
pub use turso;
use turso::{transaction::TransactionBehavior, BatchStatement, IntoParams};
use turso_parser::{
    ast::{Cmd, Stmt},
    parser::Parser,
};

/// Share this handle between workers and open a connection per session.
#[derive(Clone, Debug)]
pub struct Database(turso::Database);

impl Database {
    /// Create or reopen a dedicated MVCC file. Use a UTF-8 path ending in
    /// `.db`. To migrate a stock SQLite file, use [`Self::import_sqlite`].
    pub async fn open(path: impl AsRef<Path>) -> Result<Self, Error> {
        let path = path.as_ref();
        let filename = database_path(path)?;
        if !path.try_exists()? {
            match initialize(path).await {
                // A concurrent first opener may have published its file.
                // Validate that file exactly as on a normal reopen.
                Err(Error::Io(error))
                    if error.kind() == ErrorKind::AlreadyExists && path.try_exists()? => {}
                result => result?,
            }
        }
        check_mvcc_header(path)?;
        let database = Self(turso::Builder::new_local(filename).build().await?);
        let connection = database.connect().await?;
        let mode = connection
            .prepare("PRAGMA journal_mode")
            .await?
            .query_row(())
            .await?;
        if mode.get::<String>(0)? != "mvcc" {
            return Err(Error::Unsupported("expected an MVCC database"));
        }
        Ok(database)
    }

    /// Open a session for the current schema. Transaction guards use
    /// `BEGIN IMMEDIATE` if any table has foreign keys, and `BEGIN CONCURRENT`
    /// otherwise. Reconnect workers after schema migrations.
    pub async fn connect(&self) -> turso::Result<turso::Connection> {
        Ok(self.session().await?.0)
    }

    async fn session(&self) -> turso::Result<(turso::Connection, TransactionBehavior)> {
        let mut connection = self.0.connect()?;
        connection.busy_timeout(Duration::from_secs(5))?;
        connection.execute("PRAGMA synchronous = FULL", ()).await?;
        connection.execute("PRAGMA foreign_keys = ON", ()).await?;
        // Snapshot isolation alone allows a parent delete and child insert
        // to pass their checks against different snapshots and both commit.
        let has_references = connection
            .prepare(
                "SELECT EXISTS (SELECT 1 FROM sqlite_schema AS s,
                pragma_foreign_key_list(s.name) WHERE s.type = 'table')",
            )
            .await?
            .query_row(())
            .await?
            .get::<i64>(0)?
            != 0;
        let behavior = if has_references {
            TransactionBehavior::Immediate
        } else {
            TransactionBehavior::Concurrent
        };
        connection.set_transaction_behavior(behavior);
        Ok((connection, behavior))
    }

    /// Commit one transaction of `(sql, params)` pairs. Use one
    /// INSERT, UPDATE or DELETE per pair and `()` for no parameters.
    /// Retry only contention, replaying the entire batch with a fresh snapshot.
    /// A retry limit of zero gives the caller the first conflict.
    pub async fn write_batch<S: Into<String>, P: IntoParams>(
        &self,
        statements: impl IntoIterator<Item = (S, P)>,
        max_retries: u8,
    ) -> turso::Result<Vec<turso::BatchResult>> {
        let statements = statements
            .into_iter()
            .enumerate()
            .map(|(index, (sql, params))| {
                checked_statement(sql.into(), params).map_err(|error| {
                    turso::Error::BatchStatementFailed {
                        index,
                        error: Box::new(error),
                        results: Vec::new(),
                    }
                })
            })
            .collect::<turso::Result<Vec<_>>>()?;
        let mut retries = 0;
        loop {
            let (connection, behavior) = self.session().await?;
            let result = connection
                .transactional_batch(statements.iter().cloned(), behavior)
                .await;
            let error = match result {
                Ok(results) => return Ok(results),
                // 0.8.4 auto-aborts some MVCC conflicts before the batch
                // wrapper issues ROLLBACK. Preserve the original failure only
                // when the driver confirms that the transaction has ended.
                Err(turso::Error::BatchRollbackFailed {
                    error,
                    rollback_error,
                }) if matches!(connection.is_autocommit(), Ok(true))
                    && matches!(rollback_error.as_ref(), turso::Error::Error(message)
                            if message == "Transaction error: cannot rollback - no transaction is active") =>
                {
                    *error
                }
                Err(error) => error,
            };
            if retries >= max_retries
                || !is_contention(&error)
                || !matches!(connection.is_autocommit(), Ok(true))
            {
                return Err(error);
            }
            drop(connection);
            let delay = Duration::from_micros(100 << retries.min(6));
            futures_timer::Delay::new(delay).await;
            retries += 1;
        }
    }
}

// The native batch driver prepares only the first statement in each string.
// Parse with the matching dialect so trailing SQL cannot silently disappear.
fn checked_statement(sql: String, params: impl IntoParams) -> turso::Result<BatchStatement> {
    let mut parser = Parser::new(sql.as_bytes());
    let statement = parser
        .next_cmd()
        .map_err(|error| turso::Error::Misuse(error.to_string()))?;
    if !matches!(
        statement,
        Some(Cmd::Stmt(
            Stmt::Insert { .. } | Stmt::Update(_) | Stmt::Delete { .. }
        ))
    ) || parser.next().is_some()
    {
        return Err(turso::Error::Misuse(
            "expected a single INSERT, UPDATE or DELETE".into(),
        ));
    }
    BatchStatement::new(sql, params)
}

pub(crate) fn database_path(path: &Path) -> Result<&str, Error> {
    // The pinned engine replaces the extension with "db-log". Sharing a
    // basename between e.g. x.db and x.sqlite would alias their logical logs.
    path.to_str()
        .filter(|name| {
            path.extension().is_some_and(|ext| ext == "db")
                && name.ends_with(".db")
                && !name.starts_with(":memory:")
                && !name.starts_with("file:")
        })
        .ok_or(Error::Unsupported(
            "expected a UTF-8 local filename ending in .db",
        ))
}

pub(crate) fn check_mvcc_header(path: &Path) -> Result<(), Error> {
    if !fs::symlink_metadata(path)?.is_file() {
        return Err(Error::Unsupported("expected a regular MVCC file"));
    }
    // Opening an ordinary rollback-journal file with the Turso builder
    // already changes it to WAL. Check the read/write versions before open.
    let mut header = [0_u8; 20];
    fs::File::open(path)?.read_exact(&mut header)?;
    if &header[..16] != b"SQLite format 3\0" || header[18..] != [255, 255] {
        return Err(Error::Unsupported(
            "expected a Turso MVCC file, use Database::import_sqlite for SQLite",
        ));
    }
    Ok(())
}

/// Recognize retryable conflicts from the native driver and atomic batches.
pub fn is_contention(error: &turso::Error) -> bool {
    match error {
        turso::Error::Busy(_) | turso::Error::BusySnapshot(_) => true,
        turso::Error::BatchStatementFailed { error, .. } => is_contention(error),
        // The pinned Turso Rust binding maps this MVCC error to its generic variant.
        turso::Error::Error(message) => message == "Write-write conflict",
        _ => false,
    }
}
