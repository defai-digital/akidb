//! In-process Turso MVCC backend. Each connection owns its transaction state.

use crate::{exchange::initialize, Error};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{ErrorKind, Read},
    path::Path,
    time::Duration,
};
pub use turso;
use turso::{params::Params, transaction::TransactionBehavior, BatchStatement, IntoParams, Value};
use turso_parser::{
    ast::{Cmd, Stmt},
    lexer::Lexer,
    parser::Parser,
    token::TokenType,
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
        // Check the original leaf for links before resolving it. Turso
        // derives the WAL from the supplied name, so an NTFS short name
        // would otherwise create a second WAL for the same main file.
        #[cfg(windows)]
        let canonical = Path::new(filename).canonicalize()?;
        #[cfg(windows)]
        let filename = database_path(&canonical)?;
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
    /// otherwise. Reconnect workers after schema migrations. Explicitly finish
    /// native guards before reusing statements. The pinned driver's deferred
    /// rollback is bypassed by prepared statements after a guard is dropped.
    /// Prefer [`Self::with_transaction`] for read/modify/write operations.
    pub async fn connect(&self) -> turso::Result<turso::Connection> {
        Ok(self.session().await?.0)
    }

    async fn session(&self) -> turso::Result<(turso::Connection, TransactionBehavior)> {
        let mut connection = self.0.connect()?;
        connection.busy_timeout(crate::BUSY_TIMEOUT)?;
        configure_sync(&connection).await?;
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

    /// Run a read/modify/write decision once on a fresh session. Commit on
    /// success and roll back on error. The callback must not issue transaction
    /// control SQL or share the session or statements outside its scope.
    pub async fn with_transaction<T>(
        &self,
        run: impl AsyncFnOnce(&turso::Connection) -> turso::Result<T>,
    ) -> turso::Result<T> {
        let mut connection = self.connect().await?;
        let transaction = connection.transaction().await?;
        // Keep the guard through COMMIT so even a deferred-constraint failure
        // is rolled back explicitly. Drop alone schedules a rollback which
        // prepared statements on the same native session can bypass.
        let result = match run(&transaction).await {
            Ok(value) => transaction.execute("COMMIT", ()).await.map(|_| value),
            Err(error) => Err(error),
        };
        // finish() rolls back only if the transaction is still active.
        transaction.finish().await?;
        result
    }

    /// Commit one transaction of `(sql, params)` pairs. Use one
    /// INSERT, UPDATE or DELETE per pair and `()` for no parameters.
    /// Supply every binding exactly once. Use explicit NULL for absent data.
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

pub(crate) async fn configure_sync(connection: &turso::Connection) -> turso::Result<()> {
    connection.execute("PRAGMA synchronous = FULL", ()).await?;
    #[cfg(all(target_os = "macos", feature = "macos-fullfsync"))]
    connection.execute("PRAGMA fullfsync = ON", ()).await?;
    Ok(())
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
    let params = params.into_params()?;
    validate_bindings(&sql, &params)?;
    BatchStatement::new(sql, params)
}

// The native driver silently substitutes NULL for unbound slots and NaN.
// Its Rust Statement API does not expose parameter metadata. Use the same
// lexer and slot numbering as the pinned parser, including repeated names.
fn validate_bindings(sql: &str, params: &Params) -> turso::Result<()> {
    let numbered = |key: &[u8]| {
        let digits = key.strip_prefix(b"?")?;
        std::str::from_utf8(digits)
            .ok()?
            .parse::<usize>()
            .ok()
            .filter(|index| (1..=250_000).contains(index))
    };
    let mut highest = 0;
    let mut names = HashMap::new();
    let mut required = HashSet::new();
    let named = matches!(params, Params::Named(_));
    for token in Lexer::new(sql.as_bytes()) {
        let token = token.map_err(|err| turso::Error::Misuse(err.to_string()))?;
        if token.token_type != TokenType::TK_VARIABLE {
            continue;
        }
        let key = token.value;
        let index = match key {
            b"?" => highest + 1,
            [b'?', ..] => numbered(key)
                .ok_or_else(|| turso::Error::Misuse("invalid parameter index".into()))?,
            _ => *names.entry(key).or_insert(highest + 1),
        };
        highest = highest.max(index);
        if named {
            required.insert(index);
        }
    }
    let finite = |v: &Value| !matches!(v, Value::Real(x) if !x.is_finite());
    let valid = match params {
        Params::None => highest == 0,
        Params::Positional(values) => values.len() == highest && values.iter().all(finite),
        Params::Named(values) => {
            values.len() == required.len()
                && values.iter().all(|(name, v)| {
                    // The driver also accepts "?N" for the Nth anonymous slot.
                    let key = name.as_bytes();
                    let slot = numbered(key).or_else(|| names.get(key).copied());
                    finite(v) && slot.is_some_and(|i| required.remove(&i))
                })
        }
    };
    if !valid {
        return Err(turso::Error::Misuse(
            "expected one finite value or explicit NULL per SQL parameter".into(),
        ));
    }
    Ok(())
}

pub(crate) fn database_path(path: &Path) -> Result<&str, Error> {
    // The pinned engine replaces the extension with "db-log". Sharing a
    // basename between e.g. x.db and x.sqlite would alias their logical logs.
    path.to_str()
        .filter(|name| {
            crate::local_path(path)
                && path.extension().is_some_and(|ext| ext == "db")
                && name.ends_with(".db")
                && !name.starts_with(":memory:")
        })
        .ok_or(Error::Unsupported(
            "expected a UTF-8 local filename ending in .db",
        ))
}

pub(crate) fn check_mvcc_header(path: &Path) -> Result<(), Error> {
    let metadata = fs::symlink_metadata(path)?;
    if !crate::regular_database(path, &metadata) || metadata.len() < crate::MIN_PAGE_SIZE {
        return Err(Error::Unsupported(
            "expected a regular MVCC file with one link and at least one page",
        ));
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
