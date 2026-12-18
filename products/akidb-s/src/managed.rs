//! Managed access to a Turso connection.
use crate::{
    foreign_keys::ForeignKeys,
    migration::Permit,
    mvcc::{Bindings, Settings, WritePolicy},
};
use futures_util::lock::{Mutex, MutexGuard};
use std::{ops::Deref, time::Duration};
use turso::{
    params::Params, transaction::TransactionBehavior, Connection, Error, IntoParams, Result,
};
use turso_parser::{
    ast::{Cmd, Stmt, Update},
    parser::Parser,
};

/// Reusable application session. Open one per worker with [`crate::Database::connect`].
/// Finish guards explicitly. Reconnect after dropping an unfinished guard.
pub struct Session {
    slot: Mutex<Option<Connection>>,
    scope: Scope,
}

enum Scope {
    Application(Settings),
    // A schema script must inspect its own, potentially uncommitted DDL.
    Transaction(Option<ForeignKeys>),
}

struct Access<'a> {
    slot: MutexGuard<'a, Option<Connection>>,
    permit: Option<Permit<'a>>,
}

impl Access<'_> {
    fn autocommit(&mut self) -> Result<bool> {
        self.is_autocommit().inspect_err(|_| {
            self.slot.take();
        })
    }
}

impl Deref for Access<'_> {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        self.slot.as_ref().expect("checked on session entry")
    }
}

impl Session {
    pub(crate) fn new(connection: Connection, settings: Settings) -> Self {
        Self {
            slot: Mutex::new(Some(connection)),
            scope: Scope::Application(settings),
        }
    }

    fn in_transaction(&self) -> bool {
        matches!(self.scope, Scope::Transaction(_))
    }

    fn lock_slot(&self) -> Result<MutexGuard<'_, Option<Connection>>> {
        self.slot.try_lock().ok_or_else(|| {
            Error::Misuse("finish the active operation or cursor on this session first".into())
        })
    }

    fn access(&self) -> Result<Access<'_>> {
        let guard = self.lock_slot()?;
        if guard.is_none() {
            return Err(discarded());
        }
        Ok(Access {
            slot: guard,
            permit: None,
        })
    }

    fn enter(&self, kind: Kind) -> Result<Access<'_>> {
        let mut connection = self.access()?;
        // Acquire before inspecting the schema. Inside a transaction, the
        // outer guard already holds the permit until commit or rollback.
        if let Scope::Application(settings) = &self.scope {
            connection.permit = Some(settings.gate.enter(kind == Kind::Schema)?);
        }
        match (self.in_transaction(), connection.autocommit()?) {
            // An automatically aborted guard must reject subsequent SQL.
            (true, true) => Err(Error::Misuse("transaction already aborted".into())),
            // A transaction outside a guard has no owner to roll it back.
            (false, false) => {
                connection.slot.take();
                Err(Error::Misuse("unexpected transaction, reconnect".into()))
            }
            _ => Ok(connection),
        }
    }

    pub fn busy_timeout(&self, duration: Duration) -> Result<()> {
        self.access()?.busy_timeout(duration)
    }

    pub fn is_autocommit(&self) -> Result<bool> {
        self.access()?.autocommit()
    }

    /// Report whether this session has discarded its driver connection.
    /// Finish active operations, cursors and transaction guards first.
    /// A discarded session needs to be replaced through `Database::connect`.
    /// Verify the durable outcome of an interrupted commit separately.
    pub fn is_discarded(&self) -> Result<bool> {
        Ok(self.lock_slot()?.is_none())
    }

    /// Check the current schema at each begin, including on reused sessions.
    pub async fn transaction(&mut self) -> Result<Transaction<'_>> {
        self.begin(None).await
    }

    /// Request immediate serialization, or concurrent writes on an FK-free
    /// schema under the automatic writer policy.
    pub async fn transaction_with_behavior(
        &mut self,
        behavior: TransactionBehavior,
    ) -> Result<Transaction<'_>> {
        self.begin(Some(behavior)).await
    }

    async fn begin(&mut self, requested: Option<TransactionBehavior>) -> Result<Transaction<'_>> {
        let access = self.enter(Kind::Write)?;
        let Scope::Application(settings) = &self.scope else {
            return Err(Error::Misuse("nested transaction".into()));
        };
        let keys = settings.schema.current(&access).await?;
        settings.gate.note_foreign_keys(keys.present());
        let reserve = keys.present() || settings.policy == WritePolicy::Immediate;
        let immediate = match requested {
            None => reserve,
            Some(TransactionBehavior::Immediate) => true,
            Some(TransactionBehavior::Concurrent) if !reserve => false,
            _ => {
                return Err(Error::Misuse(
                    "use transaction() or request an allowed writer mode".into(),
                ))
            }
        };
        Transaction::start(access, immediate, Some(keys)).await
    }

    // Standalone writes on FK schemas need the same protection as manual
    // guards. Schema scripts must verify their resulting schema before commit.
    async fn run<T>(
        &self,
        kind: Kind,
        sql: &str,
        action: impl AsyncFnOnce(&Connection) -> Result<T>,
    ) -> Result<T> {
        self.operation(kind, async |c, keys| match keys {
            Some(keys) if matches!(kind, Kind::Write | Kind::Returning) => {
                keys.write(c, sql, action).await
            }
            _ => action(c).await,
        })
        .await
    }

    async fn operation<T>(
        &self,
        kind: Kind,
        action: impl AsyncFnOnce(&Connection, Option<&ForeignKeys>) -> Result<T>,
    ) -> Result<T> {
        let mut access = self.enter(kind)?;
        if kind == Kind::Read {
            return action(&access, None).await;
        }
        let settings = match &self.scope {
            Scope::Application(settings) => settings,
            Scope::Transaction(keys) => {
                let result = action(&access, keys.as_ref()).await;
                if matches!(result, Err(Error::BatchRollbackFailed { .. })) {
                    access.slot.take();
                }
                return result;
            }
        };
        let keys = if kind == Kind::Schema {
            None
        } else {
            let keys = settings.schema.current(&access).await?;
            // RETURNING needs an explicit transaction even without foreign
            // keys. A BEFORE trigger can write before query_row reports
            // QueryReturnedNoRows, e.g. on INSERT ... ON CONFLICT DO NOTHING.
            if !keys.present() && kind == Kind::Write && settings.policy == WritePolicy::Automatic {
                return action(&access, Some(&keys)).await;
            }
            Some(keys)
        };
        // Preserve the native single-statement writer reservation. Starting
        // RETURNING concurrently could turn a busy begin into a failed commit
        // and make the session unusable for a retry.
        let immediate = settings.policy == WritePolicy::Immediate
            || kind == Kind::Returning
            || keys.as_ref().is_none_or(ForeignKeys::present);
        let mut tx = Transaction::start(access, immediate, keys).await?;
        let (connection, keys) = tx.parts()?;
        let result = action(connection, keys).await;
        tx.complete(result).await
    }

    /// Prepare a single checked statement. It cannot outlive its transaction.
    ///
    /// ```compile_fail
    /// # async fn check(session: &mut akidb_s::Session) -> akidb_s::turso::Result<()> {
    /// let tx = session.transaction().await?;
    /// let mut statement = tx.prepare("SELECT 1").await?;
    /// tx.commit().await?;
    /// statement.query_row(()).await?;
    /// # Ok(()) }
    /// ```
    pub async fn prepare(&self, sql: impl AsRef<str>) -> Result<Statement<'_>> {
        self.prepare_inner(sql.as_ref(), false).await
    }

    pub async fn prepare_cached(&self, sql: impl AsRef<str>) -> Result<Statement<'_>> {
        self.prepare_inner(sql.as_ref(), true).await
    }

    async fn prepare_inner(&self, sql: &str, cached: bool) -> Result<Statement<'_>> {
        let access = self.enter(Kind::Read)?;
        let kind = validate_sql(sql, self.in_transaction(), false)?;
        let names = prepare(&access, sql, cached).await?.column_names();
        Ok(Statement {
            session: self,
            sql: sql.to_owned(),
            bindings: Bindings::parse(sql)?,
            kind,
            cached,
            names,
        })
    }

    pub async fn execute(&self, sql: impl AsRef<str>, params: impl IntoParams) -> Result<u64> {
        let sql = sql.as_ref();
        let kind = validate_sql(sql, self.in_transaction(), false)?;
        kind.check_execute()?;
        let params = Bindings::parse(sql)?.check(params)?;
        self.run(kind, sql, async |c| c.execute(sql, params).await)
            .await
    }

    pub async fn query(&self, sql: impl AsRef<str>, params: impl IntoParams) -> Result<Rows<'_>> {
        let sql = sql.as_ref();
        let kind = validate_sql(sql, self.in_transaction(), false)?;
        self.rows(sql, kind, false, Bindings::parse(sql)?.check(params)?)
            .await
    }

    async fn rows(&self, sql: &str, kind: Kind, cached: bool, params: Params) -> Result<Rows<'_>> {
        kind.check_query()?;
        if kind == Kind::Read {
            let access = self.enter(Kind::Read)?;
            let rows = prepare(&access, sql, cached).await?.query(params).await?;
            return Ok(Rows {
                names: rows.column_names(),
                stream: Some((rows, access)),
                buffered: Vec::new().into_iter(),
            });
        }
        // A standalone RETURNING must not yield success before the commit
        // checks have finished. Complete the driver statement before reuse.
        let (names, rows) = self
            .run(kind, sql, async |c| {
                let mut cursor = prepare(c, sql, cached).await?.query(params).await?;
                let names = cursor.column_names();
                let mut rows = Vec::new();
                while let Some(row) = cursor.next().await? {
                    rows.push(row);
                }
                Ok((names, rows))
            })
            .await?;
        Ok(Rows {
            names,
            stream: None,
            buffered: rows.into_iter(),
        })
    }

    /// Check the whole script before executing it. An error rolls back the
    /// standalone script. Inside a guard, the caller controls the transaction.
    pub async fn execute_batch(&self, sql: impl AsRef<str>) -> Result<()> {
        let sql = sql.as_ref();
        let kind = validate_sql(sql, self.in_transaction(), true)?;
        Bindings::parse(sql)?.check(Params::None)?;
        self.operation(kind, async |c, keys| {
            if kind == Kind::Read {
                c.execute_batch(sql).await
            } else {
                ForeignKeys::script(c, keys, sql).await
            }
        })
        .await
    }
}

fn discarded() -> Error {
    Error::Misuse("session discarded, reconnect".into())
}

/// A managed transaction. Dropping the guard discards its connection.
#[must_use]
pub struct Transaction<'a> {
    owner: MutexGuard<'a, Option<Connection>>,
    scoped: Session,
    // Drop the scoped driver connection before allowing migrations.
    permit: Option<Permit<'a>>,
}

impl Deref for Transaction<'_> {
    type Target = Session;
    fn deref(&self) -> &Session {
        &self.scoped
    }
}

impl<'a> Transaction<'a> {
    async fn start(access: Access<'a>, immediate: bool, keys: Option<ForeignKeys>) -> Result<Self> {
        // On cancellation drop the only driver handle, even without async Drop.
        let mut owner = access.slot;
        let connection = owner.take().ok_or_else(discarded)?;
        let begin = if immediate {
            "BEGIN IMMEDIATE"
        } else {
            "BEGIN CONCURRENT"
        };
        if let Err(error) = connection.execute(begin, ()).await {
            if matches!(connection.is_autocommit(), Ok(true)) {
                *owner = Some(connection);
            }
            return Err(error);
        }
        let scoped = Session {
            slot: Mutex::new(Some(connection)),
            scope: Scope::Transaction(keys),
        };
        Ok(Self {
            owner,
            scoped,
            permit: access.permit,
        })
    }

    fn parts(&mut self) -> Result<(&Connection, Option<&ForeignKeys>)> {
        let Scope::Transaction(keys) = &self.scoped.scope else {
            return Err(Error::Misuse("expected a transaction".into()));
        };
        let connection = self.scoped.slot.get_mut().as_ref().ok_or_else(discarded)?;
        Ok((connection, keys.as_ref()))
    }

    pub(crate) async fn batch(
        &mut self,
        statements: &mut Vec<(String, Params)>,
        can_retry: bool,
    ) -> Result<Vec<turso::BatchResult>> {
        let (connection, Some(keys)) = self.parts()? else {
            return Err(Error::Misuse("expected a DML transaction".into()));
        };
        // The driver consumes its inputs. Keep a copy only while a later
        // attempt can still replay the entire transaction.
        if !keys.has_step_checks() {
            return if can_retry {
                connection.batch(statements.iter().cloned()).await
            } else {
                connection.batch(std::mem::take(statements)).await
            };
        }
        let mut results = Vec::with_capacity(statements.len());
        for (index, (sql, params)) in statements.iter_mut().enumerate() {
            let outcome = keys
                .write(connection, sql, async |c| {
                    let params = if can_retry {
                        params.clone()
                    } else {
                        std::mem::replace(params, Params::None)
                    };
                    c.batch([(sql.as_str(), params)]).await
                })
                .await;
            match outcome {
                Ok(rows) => results.extend(rows),
                Err(error) => {
                    let error = match error {
                        Error::BatchStatementFailed { error, .. } => error,
                        e => Box::new(e),
                    };
                    let mut results: Vec<_> = results.into_iter().map(Some).collect();
                    results.resize_with(statements.len(), || None);
                    return Err(Error::BatchStatementFailed {
                        index,
                        error,
                        results,
                    });
                }
            }
        }
        Ok(results)
    }

    pub(crate) async fn complete<T>(self, result: Result<T>) -> Result<T> {
        match result {
            Ok(value) => self.commit().await.map(|_| value),
            Err(error) => Err(self.abort(error).await),
        }
    }

    pub async fn commit(mut self) -> Result<()> {
        let connection = self.scoped.slot.get_mut().as_ref().ok_or_else(discarded)?;
        if connection.is_autocommit()? {
            *self.owner = self.scoped.slot.get_mut().take();
            return Err(Error::Misuse("transaction already aborted".into()));
        }
        let result = async {
            let schema = match &self.scoped.scope {
                Scope::Transaction(Some(keys)) => {
                    keys.verify(connection).await?;
                    None
                }
                _ => {
                    let keys = ForeignKeys::read(connection).await?;
                    keys.verify(connection).await?;
                    Some(keys.present())
                }
            };
            connection.execute("COMMIT", ()).await?;
            if let (Some(permit), Some(present)) = (&self.permit, schema) {
                permit.schema_committed(present);
            }
            Ok(())
        }
        .await;
        if let Err(error) = result {
            // An error after the engine has ended the transaction leaves
            // no rollback to confirm. Do not return that handle to the owner.
            match connection.is_autocommit() {
                Ok(false) => return Err(self.abort(error).await),
                Ok(true) => return Err(error),
                Err(rollback_error) => {
                    return Err(Error::BatchRollbackFailed {
                        error: Box::new(error),
                        rollback_error: Box::new(rollback_error),
                    })
                }
            }
        }
        // A successful commit must not be reported as a failed write.
        *self.owner = self.scoped.slot.get_mut().take();
        Ok(())
    }

    pub async fn rollback(mut self) -> Result<()> {
        let (connection, _) = self.parts()?;
        if !connection.is_autocommit()? {
            connection.execute("ROLLBACK", ()).await?;
            if !connection.is_autocommit()? {
                return Err(Error::Misuse("rollback left a transaction open".into()));
            }
        }
        *self.owner = self.scoped.slot.get_mut().take();
        Ok(())
    }

    async fn abort(self, error: Error) -> Error {
        match self.rollback().await {
            Ok(()) => error,
            Err(rollback_error) => Error::BatchRollbackFailed {
                error: Box::new(error),
                rollback_error: Box::new(rollback_error),
            },
        }
    }
}

async fn prepare(c: &Connection, sql: &str, cached: bool) -> Result<turso::Statement> {
    if cached {
        c.prepare_cached(sql).await
    } else {
        c.prepare(sql).await
    }
}

/// A checked statement scoped to its session or transaction. Reuse a
/// prepared program with `prepare_cached`. Each execution gets fresh state.
pub struct Statement<'a> {
    session: &'a Session,
    sql: String,
    bindings: Bindings,
    kind: Kind,
    cached: bool,
    names: Vec<String>,
}

// Never retain a driver's in-progress statement between operations. In
// Turso 0.8.4 a statement that returned Busy can keep an implicit write
// open even with is_autocommit() true. Subsequent successful writes can
// disappear on close unless that statement is reset or dropped first.
impl Statement<'_> {
    pub async fn execute(&mut self, params: impl IntoParams) -> Result<u64> {
        self.kind.check_execute()?;
        let params = self.bindings.check(params)?;
        self.session
            .run(self.kind, &self.sql, async |c| {
                prepare(c, &self.sql, self.cached)
                    .await?
                    .execute(params)
                    .await
            })
            .await
    }

    pub async fn query_row(&mut self, params: impl IntoParams) -> Result<turso::Row> {
        self.kind.check_query()?;
        let params = self.bindings.check(params)?;
        self.session
            .run(self.kind, &self.sql, async |c| {
                prepare(c, &self.sql, self.cached)
                    .await?
                    .query_row(params)
                    .await
            })
            .await
    }

    pub async fn query(&mut self, params: impl IntoParams) -> Result<Rows<'_>> {
        let params = self.bindings.check(params)?;
        self.session
            .rows(&self.sql, self.kind, self.cached, params)
            .await
    }

    pub fn column_count(&self) -> usize {
        self.names.len()
    }
    pub fn column_names(&self) -> Vec<String> {
        self.names.clone()
    }
}

/// SELECT streams rows and holds its session until drained or dropped.
/// Row-returning writes finish execution and buffer the returned values.
pub struct Rows<'a> {
    names: Vec<String>,
    stream: Option<(turso::Rows, Access<'a>)>,
    buffered: std::vec::IntoIter<turso::Row>,
}

impl Rows<'_> {
    pub async fn next(&mut self) -> Result<Option<turso::Row>> {
        let Some((rows, _)) = &mut self.stream else {
            return Ok(self.buffered.next());
        };
        let row = rows.next().await;
        if !matches!(row, Ok(Some(_))) {
            self.stream.take();
        }
        row
    }

    pub fn column_count(&self) -> usize {
        self.names.len()
    }
    pub fn column_names(&self) -> Vec<String> {
        self.names.clone()
    }
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Kind {
    Read,
    Write,
    Returning,
    Script,
    Schema,
}

impl Kind {
    fn returns_rows(self) -> bool {
        matches!(self, Self::Read | Self::Returning)
    }

    // Executing a RETURNING statement through the native execute API can
    // persist the write before reporting an unexpected result row.
    fn check_execute(self) -> Result<()> {
        if self.returns_rows() {
            return Err(Error::Misuse(
                "use query or query_row for statements with result columns".into(),
            ));
        }
        Ok(())
    }

    fn check_query(self) -> Result<()> {
        if !self.returns_rows() {
            return Err(Error::Misuse(
                "use execute for statements without result columns".into(),
            ));
        }
        Ok(())
    }
}

// Parse the same dialect as the pinned driver. This covers comments, aliases
// such as END, trigger bodies and control statements after a valid prefix.
fn validate_sql(sql: &str, in_transaction: bool, script: bool) -> Result<Kind> {
    let mut kind = Kind::Read;
    let mut count = 0;
    for command in Parser::new(sql.as_bytes()) {
        let command = command.map_err(|e| Error::Misuse(e.to_string()))?;
        let next = match command {
            Cmd::Stmt(Stmt::Select(_)) => Kind::Read,
            Cmd::Stmt(
                Stmt::Insert { returning, .. }
                | Stmt::Update(Update { returning, .. })
                | Stmt::Delete { returning, .. },
            ) => {
                if returning.is_empty() {
                    Kind::Write
                } else {
                    Kind::Returning
                }
            }
            Cmd::Stmt(Stmt::Pragma { name, body: None })
                if matches!(
                    name.name.as_str().to_ascii_lowercase().as_str(),
                    "busy_timeout"
                        | "synchronous"
                        | "fullfsync"
                        | "foreign_keys"
                        | "journal_mode"
                        | "schema_version"
                        | "user_version"
                        | "application_id"
                        | "integrity_check"
                        | "page_count"
                        | "page_size"
                ) =>
            {
                Kind::Read
            }
            Cmd::Stmt(
                Stmt::CreateTable { .. }
                | Stmt::AlterTable(_)
                | Stmt::DropTable { .. }
                | Stmt::CreateIndex { .. }
                | Stmt::DropIndex { .. }
                | Stmt::CreateView { .. }
                | Stmt::DropView { .. }
                | Stmt::CreateTrigger { .. }
                | Stmt::DropTrigger { .. },
            ) if !in_transaction => Kind::Schema,
            _ => {
                return Err(Error::Misuse(
                    "statement not permitted in this managed session".into(),
                ))
            }
        };
        if script {
            next.check_execute()?;
        }
        kind = kind.max(next);
        count += 1;
    }
    if !script && count != 1 {
        return Err(Error::Misuse("expected a single SQL statement".into()));
    }
    Ok(if script && kind == Kind::Write {
        Kind::Script
    } else {
        kind
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unowned_transaction_discards_the_handle_and_releases_the_writer() -> anyhow::Result<()> {
        futures_executor::block_on(async {
            let dir = tempfile::tempdir()?;
            let db = crate::Database::open(dir.path().join("lost.db")).await?;
            let session = db.connect().await?;
            session.execute("CREATE TABLE t(id INTEGER)", ()).await?;
            // Simulate an unexpected open transaction on an outer session.
            let connection = session.access()?;
            connection.execute("BEGIN IMMEDIATE", ()).await?;
            connection.execute("INSERT INTO t VALUES(1)", ()).await?;
            drop(connection);
            assert!(session.execute("DELETE FROM t", ()).await.is_err());
            assert!(session.is_autocommit().is_err());
            let mut other = db.connect().await?;
            other.busy_timeout(Duration::ZERO)?;
            let tx = other
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .await?;
            let row = tx
                .prepare("SELECT count(*) FROM t")
                .await?
                .query_row(())
                .await?;
            assert_eq!(row.get::<i64>(0)?, 0);
            tx.rollback().await?;
            Ok(())
        })
    }
}
