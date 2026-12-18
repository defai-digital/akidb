//! In-process Turso MVCC backend. Each connection owns its transaction state.

use crate::{
    exchange::initialize,
    foreign_keys::SchemaCache,
    migration::{BatchMode, BatchWriter, Gate},
    Error, Session,
};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{ErrorKind, Read},
    path::Path,
    sync::{Arc, Once},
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

/// How managed writers acquire a snapshot. The policy is inherited by
/// sessions and clones of the configured database handle.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
#[non_exhaustive]
pub enum WritePolicy {
    /// Permit concurrent transactions on schemas without foreign keys.
    #[default]
    Automatic,
    /// Reserve the writer before reading, even without foreign keys.
    /// All writers enforcing a shared invariant must use this policy.
    Immediate,
}

#[derive(Clone, Debug)]
pub(crate) struct Settings {
    pub(crate) schema: SchemaCache,
    pub(crate) gate: Arc<Gate>,
    pub(crate) policy: WritePolicy,
}

impl Settings {
    async fn batch_writer(
        &self,
        max_retries: u8,
        retries: u8,
        retrying_conflict: bool,
        timeout: Duration,
    ) -> turso::Result<Option<BatchWriter<'_>>> {
        let immediate = self.policy == WritePolicy::Immediate;
        // An Immediate writer, an FK writer or the last retry must wait
        // for any extra attempts that started before pressure changed.
        let mode = if immediate
            || self.gate.expects_foreign_keys()
            || (retrying_conflict && retries == max_retries)
        {
            BatchMode::Reserved
        } else if retrying_conflict {
            BatchMode::Queued
        } else if max_retries == 0 || !self.gate.queue_new_batches() {
            return Ok(None);
        } else if retries == 0 && max_retries > 2 {
            BatchMode::Flexible
        } else {
            BatchMode::Queued
        };
        // Automatic scheduling is advisory. On timeout, try the driver
        // instead of consuming a retry based on a possibly stale hint.
        match self.gate.wait_for_batch(timeout, mode).await {
            None if immediate => Err(turso::Error::Busy("waiting for an immediate batch".into())),
            guard => Ok(guard),
        }
    }
}

/// Share this handle between workers and open a connection per session.
#[derive(Clone, Debug)]
pub struct Database {
    inner: turso::Database,
    pub(crate) settings: Settings,
}

/// futures-timer 3.0.x starts its global helper thread on the first `Delay`.
/// If that thread cannot be created, the crate returns an inert handle with no
/// error and polling the resulting `Delay` panics. Create and drop one `Delay`
/// per process when a database is opened, before later thread exhaustion can
/// reach a waiting path. Whether the helper thread actually started cannot be
/// checked here because the crate exposes no error for it.
fn ensure_timer_thread() {
    static PRIMED: Once = Once::new();
    PRIMED.call_once(|| drop(futures_timer::Delay::new(Duration::ZERO)));
}

impl Database {
    /// Create or reopen a dedicated MVCC file. Use a UTF-8 path ending in
    /// `.db`. To migrate a stock SQLite file, use [`Self::import_sqlite`].
    pub async fn open(path: impl AsRef<Path>) -> Result<Self, Error> {
        ensure_timer_thread();
        let path = path.as_ref();
        database_path(path)?;
        if !path.try_exists()? {
            match initialize(path).await {
                // A concurrent first opener may have published its file.
                // Validate that file exactly as on a normal reopen.
                Err(Error::Io(error))
                    if error.kind() == ErrorKind::AlreadyExists && path.try_exists()? => {}
                result => result?,
            }
        }
        Self::open_existing(path).await
    }

    /// Reopen a provisioned MVCC database without initializing a new one.
    /// A missing main file or invalid header fails before opening the engine.
    pub async fn open_existing(path: impl AsRef<Path>) -> Result<Self, Error> {
        ensure_timer_thread();
        let path = path.as_ref();
        let filename = database_path(path)?;
        check_mvcc_header(path)?;
        // Check the original leaf for links before resolving it. Turso
        // derives the WAL from the supplied name, so an NTFS short name
        // would otherwise create a second WAL for the same main file.
        #[cfg(windows)]
        let canonical = Path::new(filename).canonicalize()?;
        #[cfg(windows)]
        let filename = database_path(&canonical)?;
        let gate = Gate::for_file(Path::new(filename))?;
        let _permit = gate.enter(false)?;
        let database = Self {
            inner: crate::checkpoint::open(filename, &gate).await?,
            settings: Settings {
                gate: gate.clone(),
                schema: SchemaCache::default(),
                policy: WritePolicy::default(),
            },
        };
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

    /// Choose the policy before sharing this handle with application workers.
    /// Existing clones, previously opened sessions and independent opens retain
    /// their own policy. The choice does not modify the on-disk database.
    #[must_use]
    pub fn with_write_policy(mut self, policy: WritePolicy) -> Self {
        self.settings.policy = policy;
        self
    }

    /// Open a reusable managed session. Its guards select the write mode at
    /// each begin. Finish schema migrations before serving traffic.
    pub async fn connect(&self) -> turso::Result<Session> {
        let _permit = self.settings.gate.enter(false)?;
        Ok(Session::new(
            self.configured().await?,
            self.settings.clone(),
        ))
    }

    /// Access the unfiltered Turso driver for native tools. Explicit SQL and
    /// driver settings bypass the managed transaction rules. Never mix native
    /// writers with managed writers. Reconnect after each schema change.
    /// Handles using [`WritePolicy::Immediate`] reject native access.
    pub async fn connect_native(&self) -> turso::Result<turso::Connection> {
        if self.settings.policy == WritePolicy::Immediate {
            return Err(turso::Error::Misuse(
                "native access would bypass the immediate writer policy".into(),
            ));
        }
        let _permit = self.settings.gate.enter(false)?;
        let mut connection = self.configured().await?;
        let behavior = if self.settings.schema.current(&connection).await?.present() {
            TransactionBehavior::Immediate
        } else {
            TransactionBehavior::Concurrent
        };
        connection.set_transaction_behavior(behavior);
        Ok(connection)
    }

    pub(crate) async fn configured(&self) -> turso::Result<turso::Connection> {
        let connection = self.inner.connect()?;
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
    /// With [`WritePolicy::Immediate`], each attempt waits up to five seconds
    /// for other queued batches to the same file before opening a session.
    /// Automatic batches can also wait when the schema has foreign keys.
    /// With retries enabled, write-write conflicts can temporarily queue
    /// batches to the same file. Each begin still checks the schema.
    pub async fn write_batch<S: Into<String>, P: IntoParams>(
        &self,
        statements: impl IntoIterator<Item = (S, P)>,
        max_retries: u8,
    ) -> turso::Result<Vec<turso::BatchResult>> {
        let mut statements = checked_batch(statements)?;
        if statements.is_empty() {
            return Ok(Vec::new());
        }
        let _pending = (max_retries != 0 && self.settings.policy == WritePolicy::Automatic)
            .then(|| self.settings.gate.track_batch());
        let mut retries = 0;
        let mut conflict = None;
        loop {
            let result = async {
                // Wait without a connection or migration permit. Release
                // the writer after the session closes and before backoff.
                let _writer = self
                    .settings
                    .batch_writer(
                        max_retries,
                        retries,
                        conflict.is_some(),
                        crate::BUSY_TIMEOUT,
                    )
                    .await?;
                let mut session = self.connect().await?;
                let mut tx = session.transaction().await?;
                let result = tx.batch(&mut statements, retries < max_retries).await;
                tx.complete(result).await
            }
            .await;
            match result {
                Ok(results) => return Ok(results),
                Err(error) if retries == max_retries => return Err(error),
                Err(error) => match contention(&error) {
                    Some(Contention::WriteConflict) => {
                        conflict.get_or_insert_with(|| self.settings.gate.register_conflict());
                    }
                    Some(Contention::Busy) => {}
                    None => return Err(error),
                },
            }
            if retries + 1 == max_retries {
                if let Some(conflict) = &conflict {
                    conflict.protect_last_retry();
                }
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

fn checked_batch<S: Into<String>, P: IntoParams>(
    statements: impl IntoIterator<Item = (S, P)>,
) -> turso::Result<Vec<(String, Params)>> {
    let mut checked: Vec<(String, Params)> = Vec::new();
    let mut bindings = Bindings::default();
    for (index, (sql, params)) in statements.into_iter().enumerate() {
        let failed = |error| turso::Error::BatchStatementFailed {
            index,
            error: Box::new(error),
            results: Vec::new(),
        };
        let sql = sql.into();
        // Only adjacent, byte-identical SQL shares syntax and slot checks.
        // Each execution still validates its own parameters before we begin.
        if checked.last().is_none_or(|(previous, _)| previous != &sql) {
            bindings = dml_bindings(&sql).map_err(failed)?;
        }
        checked.push((sql, bindings.check(params).map_err(failed)?));
    }
    Ok(checked)
}

// The native batch driver prepares only the first statement in each string.
// Parse with the matching dialect so trailing SQL cannot silently disappear.
fn dml_bindings(sql: &str) -> turso::Result<Bindings> {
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
    Bindings::parse(sql)
}

// The native driver silently substitutes NULL for unbound slots and NaN.
// The driver does not expose parameter metadata. Keep only the slot layout
// from the pinned parser's lexer. Values never survive an execution here.
#[derive(Default)]
pub(crate) struct Bindings {
    highest: usize,
    names: HashMap<Box<[u8]>, usize>,
    // Most statements use every slot from 1 through highest. Allocate a
    // separate set only if an explicit ?N jumps over an unused index.
    sparse: Option<HashSet<usize>>,
}

fn numbered(key: &[u8]) -> Option<usize> {
    let digits = key.strip_prefix(b"?")?;
    std::str::from_utf8(digits)
        .ok()?
        .parse::<usize>()
        .ok()
        .filter(|index| (1..=250_000).contains(index))
}

impl Bindings {
    pub(crate) fn parse(sql: &str) -> turso::Result<Self> {
        let mut layout = Self::default();
        for token in Lexer::new(sql.as_bytes()) {
            let token = token.map_err(|err| turso::Error::Misuse(err.to_string()))?;
            if token.token_type != TokenType::TK_VARIABLE {
                continue;
            }
            let key = token.value;
            let index = match key {
                b"?" => layout.highest + 1,
                [b'?', ..] => numbered(key)
                    .ok_or_else(|| turso::Error::Misuse("invalid parameter index".into()))?,
                _ => match layout.names.get(key) {
                    Some(&index) => index,
                    None => {
                        let index = layout.highest + 1;
                        layout.names.insert(key.into(), index);
                        index
                    }
                },
            };
            if index > layout.highest + 1 && layout.sparse.is_none() {
                layout.sparse = Some((1..=layout.highest).collect());
            }
            if let Some(slots) = &mut layout.sparse {
                slots.insert(index);
            }
            layout.highest = layout.highest.max(index);
        }
        Ok(layout)
    }

    pub(crate) fn check(&self, params: impl IntoParams) -> turso::Result<Params> {
        let params = params.into_params()?;
        let finite = |v: &Value| !matches!(v, Value::Real(x) if !x.is_finite());
        let valid = match &params {
            Params::None => self.highest == 0,
            Params::Positional(values) => values.len() == self.highest && values.iter().all(finite),
            Params::Named(values) => {
                let count = self.sparse.as_ref().map_or(self.highest, HashSet::len);
                let mut seen = HashSet::new();
                values.len() == count
                    && values.iter().all(|(name, v)| {
                        // The driver also accepts "?N" for the Nth anonymous slot.
                        let key = name.as_bytes();
                        let slot = numbered(key).or_else(|| self.names.get(key).copied());
                        finite(v)
                            && slot.is_some_and(|i| {
                                i <= self.highest
                                    && self.sparse.as_ref().is_none_or(|slots| slots.contains(&i))
                                    && seen.insert(i)
                            })
                    })
            }
        };
        if !valid {
            return Err(turso::Error::Misuse(
                "expected one finite value or explicit NULL per SQL parameter".into(),
            ));
        }
        Ok(params)
    }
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
    contention(error).is_some()
}

enum Contention {
    Busy,
    WriteConflict,
}

fn contention(error: &turso::Error) -> Option<Contention> {
    match error {
        // Includes migration conflicts and timeouts. These don't imply
        // concurrent batches are trying to modify the same row.
        turso::Error::Busy(_) | turso::Error::BusySnapshot(_) => Some(Contention::Busy),
        turso::Error::BatchStatementFailed { error, .. } => contention(error),
        // The pinned Turso Rust binding maps this MVCC error to its generic variant.
        turso::Error::Error(message) if message == "Write-write conflict" => {
            Some(Contention::WriteConflict)
        }
        // In particular, never replay a BatchRollbackFailed.
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_executor::block_on;
    use futures_util::FutureExt;
    use std::{
        future::{poll_fn, Future},
        pin::pin,
        task::Poll,
    };

    #[test]
    fn only_write_conflicts_trigger_batch_queueing() {
        use turso::Error::*;
        let conflict = BatchStatementFailed {
            index: 1,
            error: Box::new(Error("Write-write conflict".into())),
            results: Vec::new(),
        };
        assert!(matches!(
            contention(&conflict),
            Some(Contention::WriteConflict)
        ));
        for error in [Busy("migration".into()), BusySnapshot("aborted".into())] {
            assert!(matches!(contention(&error), Some(Contention::Busy)));
        }
        assert!(!is_contention(&Error("Write-write conflict!".into())));
        assert!(!is_contention(&BatchRollbackFailed {
            error: Box::new(conflict),
            rollback_error: Box::new(Busy("rollback".into())),
        }));
    }

    #[test]
    fn reserved_batches_wait_for_an_already_admitted_extra_writer() -> turso::Result<()> {
        block_on(async {
            let automatic = Settings {
                schema: SchemaCache::default(),
                gate: Arc::default(),
                policy: WritePolicy::Automatic,
            };
            let immediate = Settings {
                policy: WritePolicy::Immediate,
                ..automatic.clone()
            };
            let gate = &automatic.gate;
            let _pending: Vec<_> = (0..32).map(|_| gate.track_batch()).collect();
            let conflicts: Vec<_> = (0..8).map(|_| gate.register_conflict()).collect();
            let turn = automatic
                .batch_writer(1, 0, false, Duration::ZERO)
                .await?
                .unwrap();
            let extra = automatic
                .batch_writer(3, 0, false, crate::BUSY_TIMEOUT)
                .await?
                .unwrap();
            drop(turn);
            assert!(
                matches!(
                    immediate.batch_writer(0, 0, false, Duration::ZERO).await,
                    Err(turso::Error::Busy(_))
                ),
                "immediate writer passed a live extra writer"
            );
            assert!(immediate
                .batch_writer(1, 0, false, crate::BUSY_TIMEOUT)
                .now_or_never()
                .is_none());
            gate.note_foreign_keys(true);
            assert!(automatic
                .batch_writer(0, 0, false, crate::BUSY_TIMEOUT)
                .now_or_never()
                .is_none());
            gate.note_foreign_keys(false);
            conflicts[0].protect_last_retry();
            let mut last = pin!(automatic.batch_writer(3, 3, true, crate::BUSY_TIMEOUT));
            assert!(last.as_mut().now_or_never().is_none());
            drop(extra);
            let reservation = last.await?.unwrap();
            drop(reservation);
            assert!(immediate
                .batch_writer(0, 0, false, Duration::ZERO)
                .await?
                .is_some());
            Ok(())
        })
    }

    #[test]
    fn an_isolated_conflict_queues_only_the_retry() -> turso::Result<()> {
        block_on(async {
            let settings = Settings {
                schema: SchemaCache::default(),
                gate: Arc::default(),
                policy: WritePolicy::Automatic,
            };
            let _conflict = settings.gate.register_conflict();
            assert!(settings
                .batch_writer(2, 0, false, Duration::ZERO)
                .await?
                .is_none());
            assert!(settings
                .batch_writer(2, 1, true, Duration::ZERO)
                .await?
                .is_some());
            Ok(())
        })
    }

    #[test]
    fn cancelled_retries_release_the_shared_queue() -> anyhow::Result<()> {
        block_on(async {
            let directory = tempfile::tempdir()?;
            let path = directory.path().join("conflict.db");
            let db = Database::open(&path).await?;
            let other = Database::open_existing(&path).await?;
            let mut session = db.connect().await?;
            session
                .execute_batch(
                    "CREATE TABLE t(id INTEGER PRIMARY KEY, n INTEGER);
                     INSERT INTO t VALUES(1,0),(2,0),(3,0);",
                )
                .await?;
            let update = "UPDATE t SET n=n+1 WHERE id=?1";
            let batch = [(update, [2]), ("DELETE FROM t WHERE id=?1", [1])];
            let owner = session.transaction().await?;
            owner.execute(update, [1]).await?;
            let gate = &db.settings.gate;
            let guard = gate
                .wait_for_batch(Duration::ZERO, BatchMode::Queued)
                .await
                .unwrap();
            let error = other.write_batch(batch, 0).await.unwrap_err();
            assert!(is_contention(&error));
            assert!(!gate.queue_new_batches());

            for _ in 0..2 {
                // The first attempt is concurrent. Pin the queue so the
                // conflicting retry cannot run before we inspect it.
                let mut retry = pin!(other.write_batch(batch, 1));
                poll_fn(|cx| {
                    assert!(retry.as_mut().poll(cx).is_pending());
                    if gate.queue_new_batches() {
                        Poll::Ready(())
                    } else {
                        Poll::Pending
                    }
                })
                .await;
                assert!(db
                    .settings
                    .batch_writer(1, 0, false, crate::BUSY_TIMEOUT)
                    .now_or_never()
                    .is_none());
                // Advisory timeout permits a real attempt. Zero-retry
                // callers can still write other rows without waiting.
                assert!(db
                    .settings
                    .batch_writer(1, 0, false, Duration::ZERO)
                    .await?
                    .is_none());
                db.write_batch([(update, [3])], 0).await?;
            }
            assert!(!gate.queue_new_batches());
            drop(guard);
            // Exhaustion must clear the same registration as cancellation.
            let error = other.write_batch(batch, 2).await.unwrap_err();
            assert!(matches!(
                error,
                turso::Error::BatchStatementFailed { index: 1, .. }
            ));
            assert!(is_contention(&error));
            assert!(!gate.queue_new_batches());
            owner.commit().await?;
            let row = session
                .prepare("SELECT sum(n), count(*) FROM t")
                .await?
                .query_row(())
                .await?;
            assert_eq!((row.get::<i64>(0)?, row.get::<i64>(1)?), (3, 3));
            assert!(other
                .settings
                .batch_writer(1, 0, false, Duration::ZERO)
                .await?
                .is_none());
            Ok(())
        })
    }

    #[test]
    fn foreign_key_queue_tracks_committed_ddl_and_rechecks_after_waiting() -> anyhow::Result<()> {
        block_on(async {
            let directory = tempfile::tempdir()?;
            let path = directory.path().join("schema.db");
            let db = Database::open(&path).await?;
            let other = Database::open_existing(&path).await?;
            let session = db.connect().await?;
            session
                .execute_batch(
                    "CREATE TABLE parent(id INTEGER PRIMARY KEY);
                     INSERT INTO parent VALUES(1);
                     CREATE TABLE child(k INTEGER REFERENCES parent(id));",
                )
                .await?;
            let gate = &other.settings.gate;
            assert!(gate.expects_foreign_keys());
            let guard = gate
                .wait_for_batch(Duration::ZERO, BatchMode::Queued)
                .await
                .unwrap();
            let mut pending = pin!(other.write_batch([("DELETE FROM parent", ())], 0));
            assert!(pending.as_mut().now_or_never().is_none());
            // A queued batch has no migration permit. The new relationship
            // must be enforced even if the pre-queue hint becomes stale.
            session.execute("DROP TABLE child", ()).await?;
            assert!(!gate.expects_foreign_keys());
            session
                .execute_batch(
                    "CREATE TABLE replacement(k INTEGER REFERENCES parent(id));
                     INSERT INTO replacement VALUES(1);",
                )
                .await?;
            gate.note_foreign_keys(false);
            drop(guard);
            let error = pending.await.unwrap_err();
            assert!(!is_contention(&error), "{error:?}");
            assert!(gate.expects_foreign_keys());
            assert!(other
                .settings
                .batch_writer(0, 0, false, Duration::ZERO)
                .await?
                .is_some());
            session.execute("DROP TABLE replacement", ()).await?;
            assert!(!gate.expects_foreign_keys());
            let result = other.write_batch([("DELETE FROM parent", ())], 0).await?;
            assert_eq!(result[0].rows_affected(), 1);
            Ok(())
        })
    }

    #[test]
    fn cancelling_a_queued_batch_allows_the_next_writer() -> anyhow::Result<()> {
        block_on(async {
            let directory = tempfile::tempdir()?;
            let path = directory.path().join("queued.db");
            let db = Database::open(&path).await?;
            let session = db.connect().await?;
            session.execute("CREATE TABLE t(v INTEGER)", ()).await?;
            let writer = Database::open_existing(path)
                .await?
                .with_write_policy(WritePolicy::Immediate);
            let insert = [("INSERT INTO t VALUES (1)", ())];

            let guard = writer
                .settings
                .batch_writer(0, 0, false, Duration::ZERO)
                .await?
                .unwrap();
            {
                let mut pending = pin!(writer.write_batch(insert, 0));
                assert!(pending.as_mut().now_or_never().is_none());
                assert!(matches!(
                    writer
                        .settings
                        .batch_writer(0, 0, false, Duration::ZERO)
                        .await,
                    Err(turso::Error::Busy(_))
                ));

                // Queued callers have not opened a transaction or blocked DDL.
                session.execute("CREATE TABLE other(v INTEGER)", ()).await?;
            }
            drop(guard);
            writer.write_batch(insert, 0).await?;
            let row = session
                .prepare("SELECT count(*) FROM t")
                .await?
                .query_row(())
                .await?;
            assert_eq!(row.get::<i64>(0)?, 1);
            Ok(())
        })
    }
}
