//! In-process Turso MVCC backend. Each connection owns its transaction state.

use crate::{exchange::initialize, foreign_keys::SchemaCache, Error, Session};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{ErrorKind, Read},
    path::Path,
    time::Duration,
};
pub use turso;
use turso::{params::Params, transaction::TransactionBehavior, IntoParams, Value};
use turso_parser::{
    ast::{Cmd, Stmt},
    lexer::Lexer,
    parser::Parser,
    token::TokenType,
};

/// Share this handle between workers and open a connection per session.
#[derive(Clone, Debug)]
pub struct Database(turso::Database, SchemaCache);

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
        let database = Self(
            crate::checkpoint::open(filename).await?,
            SchemaCache::default(),
        );
        let connection = database.configured().await?;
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

    /// Open a reusable managed session. Its guards select the write mode at
    /// each begin. Finish schema migrations before serving traffic.
    pub async fn connect(&self) -> turso::Result<Session> {
        Ok(Session::new(self.configured().await?, self.1.clone()))
    }

    /// Access the unfiltered Turso driver for native tools. Explicit SQL and
    /// driver settings bypass the managed transaction rules. Never mix native
    /// writers with managed writers. Reconnect after each schema change.
    pub async fn connect_native(&self) -> turso::Result<turso::Connection> {
        let mut connection = self.configured().await?;
        let behavior = if self.1.current(&connection).await?.present() {
            TransactionBehavior::Immediate
        } else {
            TransactionBehavior::Concurrent
        };
        connection.set_transaction_behavior(behavior);
        Ok(connection)
    }

    async fn configured(&self) -> turso::Result<turso::Connection> {
        let connection = self.0.connect()?;
        connection.busy_timeout(crate::BUSY_TIMEOUT)?;
        configure_sync(&connection).await?;
        connection.execute("PRAGMA foreign_keys = ON", ()).await?;
        Ok(connection)
    }

    /// Run a read/modify/write decision once. The callback can neither issue
    /// transaction control SQL nor return a statement or cursor from its scope.
    ///
    /// ```compile_fail
    /// # async fn read(db: &akidb_s::Database) -> akidb_s::turso::Result<()> {
    /// let mut rows = db.with_transaction(async |tx| tx.query("SELECT 1", ()).await).await?;
    /// rows.next().await?;
    /// # Ok(()) }
    /// ```
    pub async fn with_transaction<T>(
        &self,
        run: impl AsyncFnOnce(&Session) -> turso::Result<T>,
    ) -> turso::Result<T> {
        self.scoped(false, run).await
    }

    /// Reserve the writer before reading. All writers that participate in
    /// the same cross-row invariant must use this mode and retry the entire
    /// decision on contention. The callback runs at most once per call.
    ///
    /// ```no_run
    /// # async fn sign_off(db: &akidb_s::Database, id: i64) -> akidb_s::turso::Result<bool> {
    /// db.with_immediate_transaction(async |tx| {
    ///     let row = tx.prepare("SELECT count(*) FROM duty WHERE active = 1")
    ///         .await?.query_row(()).await?;
    ///     if row.get::<i64>(0)? <= 1 {
    ///         return Ok(false);
    ///     }
    ///     let changed = tx.execute(
    ///         "UPDATE duty SET active = 0 WHERE id = ?1 AND active = 1", [id]
    ///     ).await?;
    ///     Ok(changed == 1)
    /// }).await
    /// # }
    /// ```
    pub async fn with_immediate_transaction<T>(
        &self,
        run: impl AsyncFnOnce(&Session) -> turso::Result<T>,
    ) -> turso::Result<T> {
        self.scoped(true, run).await
    }

    async fn scoped<T>(
        &self,
        immediate: bool,
        run: impl AsyncFnOnce(&Session) -> turso::Result<T>,
    ) -> turso::Result<T> {
        let mut session = self.connect().await?;
        let tx = if immediate {
            session
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .await?
        } else {
            session.transaction().await?
        };
        let result = run(&tx).await;
        tx.complete(result).await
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
        if statements.is_empty() {
            return Ok(Vec::new());
        }
        let mut retries = 0;
        loop {
            let result = async {
                let mut session = self.connect().await?;
                let mut tx = session.transaction().await?;
                let result = tx.batch(&statements).await;
                tx.complete(result).await
            }
            .await;
            match result {
                Ok(results) => return Ok(results),
                // The session is closed after the attempt. A rollback failure
                // preserves both errors and is never classified as contention.
                Err(e) if retries < max_retries && is_contention(&e) => {}
                Err(e) => return Err(e),
            }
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
fn checked_statement(sql: String, params: impl IntoParams) -> turso::Result<(String, Params)> {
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
    Ok((sql, params))
}

// The native driver silently substitutes NULL for unbound slots and NaN.
// Its Rust Statement API does not expose parameter metadata. Use the same
// lexer and slot numbering as the pinned parser, including repeated names.
pub(crate) fn validate_bindings(sql: &str, params: &Params) -> turso::Result<()> {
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
