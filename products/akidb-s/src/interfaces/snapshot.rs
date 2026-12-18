use std::{
    collections::BTreeMap,
    fs::File,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use akidb_s::rusqlite::{
    self,
    config::DbConfig,
    hooks::{AuthAction, AuthContext, Authorization},
    limits::Limit,
    params_from_iter,
    types::{Value, ValueRef},
    Connection, OpenFlags, Statement,
};
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use tempfile::TempDir;
use tokio::sync::Semaphore;

pub const REQUEST_LIMIT: usize = 64 * 1024;
pub const RESPONSE_LIMIT: usize = 1024 * 1024;
const PARAM_LIMIT: usize = 32;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Policy {
    snapshot_id: String,
    max_rows: usize,
    max_bytes: usize,
    timeout_ms: u64,
    queries: BTreeMap<String, String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    content = "value",
    rename_all = "snake_case",
    deny_unknown_fields
)]
pub enum Cell {
    Null,
    Integer(String),
    Real(f64),
    Text(String),
    Blob(String),
}

impl Cell {
    fn bind(self) -> Result<Value, QueryError> {
        Ok(match self {
            Self::Null => Value::Null,
            Self::Integer(value) => Value::Integer(value.parse().map_err(|_| QueryError::Invalid)?),
            Self::Real(value) if value.is_finite() => Value::Real(value),
            Self::Real(_) => return Err(QueryError::Invalid),
            Self::Text(value) => Value::Text(value),
            Self::Blob(value) => {
                Value::Blob(STANDARD.decode(value).map_err(|_| QueryError::Invalid)?)
            }
        })
    }

    // A string's unescaped length bounds its JSON size from below. Avoid
    // copying oversized text or encoding a BLOB that cannot fit in the row.
    fn read(value: ValueRef<'_>, remaining: usize) -> Result<Option<Self>, QueryError> {
        Ok(Some(match value {
            ValueRef::Null => Self::Null,
            ValueRef::Integer(value) => Self::Integer(value.to_string()),
            ValueRef::Real(value) if value.is_finite() => Self::Real(value),
            ValueRef::Real(_) => return Err(QueryError::Execution),
            ValueRef::Text(value) => {
                let text = std::str::from_utf8(value).map_err(|_| QueryError::Execution)?;
                if text.len() > remaining {
                    return Ok(None);
                }
                Self::Text(text.to_owned())
            }
            ValueRef::Blob(value) => {
                if base64::encoded_len(value.len(), true).is_none_or(|size| size > remaining) {
                    return Ok(None);
                }
                Self::Blob(STANDARD.encode(value))
            }
        }))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QueryRequest {
    pub name: String,
    #[serde(default)]
    pub params: Vec<Cell>,
}

#[derive(Serialize)]
pub struct QueryResult {
    pub snapshot_id: String,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Cell>>,
}

#[derive(Clone, Serialize)]
pub struct RegisteredQuery {
    pub name: String,
    pub parameter_count: usize,
}

#[derive(Clone, Serialize)]
pub struct Catalog {
    pub snapshot_id: String,
    pub queries: Vec<RegisteredQuery>,
}

#[derive(Debug, thiserror::Error)]
pub enum QueryError {
    #[error("INVALID_REQUEST")]
    Invalid,
    #[error("UNKNOWN_QUERY")]
    Unknown,
    #[error("LIMIT_EXCEEDED")]
    Limit,
    #[error("BUSY")]
    Busy,
    #[error("TIMEOUT")]
    Timeout,
    #[error("CANCELLED")]
    Cancelled,
    #[error("EXECUTION_FAILED")]
    Execution,
}

impl From<rusqlite::Error> for QueryError {
    fn from(error: rusqlite::Error) -> Self {
        use rusqlite::ErrorCode::{OperationInterrupted, TooBig};
        match error.sqlite_error_code() {
            Some(OperationInterrupted) => Self::Timeout,
            Some(TooBig) => Self::Limit,
            _ => Self::Execution,
        }
    }
}

pub fn read_json<T: serde::de::DeserializeOwned>(reader: impl Read, limit: usize) -> Result<T> {
    let mut bytes = Vec::new();
    reader.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= limit, "INPUT_TOO_LARGE");
    serde_json::from_slice(&bytes).context("INVALID_JSON")
}

fn json_len(value: &impl Serialize) -> serde_json::Result<usize> {
    #[derive(Default)]
    struct Count(usize);

    impl Write for Count {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0 += bytes.len();
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    let mut bytes = Count::default();
    serde_json::to_writer(&mut bytes, value)?;
    Ok(bytes.0)
}

pub struct Snapshot {
    // Release the SQLite handle before removing the pinned file on Windows.
    idle: Mutex<Option<Connection>>,
    _directory: TempDir,
    path: PathBuf,
    policy: Policy,
    catalog: Catalog,
    admission: Arc<Semaphore>,
}

impl Snapshot {
    pub fn open(source: &Path, policy_path: &Path) -> Result<Arc<Self>> {
        let policy: Policy = read_json(File::open(policy_path)?, 256 * 1024)?;
        ensure!(
            !policy.snapshot_id.is_empty()
                && policy.snapshot_id.len() <= 128
                && !policy.snapshot_id.chars().any(char::is_control)
                && (1..=1000).contains(&policy.max_rows)
                && (1024..=RESPONSE_LIMIT).contains(&policy.max_bytes)
                && (1..=10_000).contains(&policy.timeout_ms)
                && (1..=64).contains(&policy.queries.len()),
            "INVALID_POLICY"
        );
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("pinned.sqlite");
        akidb_s::restore(source, &path).context("INVALID_SNAPSHOT")?;
        let (connection, reusable) = connection(&path, &policy)?;
        let mut queries = Vec::with_capacity(policy.queries.len());
        for (name, sql) in &policy.queries {
            ensure!(
                (1..=64).contains(&name.len())
                    && name.bytes().all(|byte| byte.is_ascii_lowercase()
                        || byte.is_ascii_digit()
                        || byte == b'_')
                    && sql.len() <= 8192,
                "INVALID_POLICY"
            );
            let statement = connection.prepare(sql).context("INVALID_QUERY_POLICY")?;
            validate_statement(&statement).context("INVALID_QUERY_POLICY")?;
            queries.push(RegisteredQuery {
                name: name.clone(),
                parameter_count: statement.parameter_count(),
            });
        }
        let catalog = Catalog {
            snapshot_id: policy.snapshot_id.clone(),
            queries,
        };
        ensure!(json_len(&catalog)? <= policy.max_bytes, "INVALID_POLICY");
        Ok(Arc::new(Self {
            idle: Mutex::new(reusable.then_some(connection)),
            _directory: directory,
            path,
            policy,
            catalog,
            admission: Arc::new(Semaphore::new(1)),
        }))
    }

    pub fn catalog(&self) -> Catalog {
        self.catalog.clone()
    }

    pub async fn query(self: Arc<Self>, request: QueryRequest) -> Result<QueryResult, QueryError> {
        if request.params.len() > PARAM_LIMIT
            || json_len(&request.params).map_err(|_| QueryError::Invalid)? > REQUEST_LIMIT
        {
            return Err(QueryError::Limit);
        }
        let permit = self
            .admission
            .clone()
            .try_acquire_owned()
            .map_err(|_| QueryError::Busy)?;
        let cancelled = CancelOnDrop(Arc::new(AtomicBool::new(false)));
        let stop = cancelled.0.clone();
        let deadline = Instant::now() + Duration::from_millis(self.policy.timeout_ms);
        let worker = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            self.read(request, deadline, stop)
        });
        // A queued worker or a single expensive SQLite operation may not
        // poll the progress handler in time. Stop waiting at the deadline,
        // leaving admission with the worker until it has actually stopped.
        let output = tokio::time::timeout_at(deadline.into(), worker)
            .await
            .map_err(|_| QueryError::Timeout)?
            .map_err(|_| QueryError::Execution)?;
        if Instant::now() >= deadline {
            return Err(QueryError::Timeout);
        }
        output
    }

    fn read(
        &self,
        request: QueryRequest,
        deadline: Instant,
        stop: Arc<AtomicBool>,
    ) -> Result<QueryResult, QueryError> {
        check_progress(deadline, &stop)?;
        let sql = self
            .policy
            .queries
            .get(&request.name)
            .ok_or(QueryError::Unknown)?;
        let params = request
            .params
            .into_iter()
            .map(Cell::bind)
            .collect::<Result<Vec<_>, _>>()?;
        let idle = self.idle.lock().map_err(|_| QueryError::Execution)?.take();
        let (mut connection, reusable) = match idle {
            Some(connection) => (connection, true),
            None => connection(&self.path, &self.policy)?,
        };
        let cancelled = stop.clone();
        connection.progress_handler(
            500,
            Some(move || cancelled.load(Ordering::Relaxed) || Instant::now() >= deadline),
        )?;
        // rusqlite trims Unicode whitespace before preparing a cached statement.
        // SQLite can treat those bytes as part of an identifier.
        let result = if reusable && sql.trim().len() == sql.len() {
            let mut statement = connection.prepare_cached(sql)?;
            self.read_rows(&mut statement, params, deadline, &stop)
        } else {
            let mut statement = connection.prepare(sql)?;
            self.read_rows(&mut statement, params, deadline, &stop)
        };
        check_progress(deadline, &stop)?;
        // Rows have reset the cursor and cached statements have cleared
        // their bindings. Keep the reader after ordinary policy rejections,
        // but discard it after execution errors or interruption.
        if reusable && matches!(result, Ok(_) | Err(QueryError::Invalid | QueryError::Limit)) {
            connection.progress_handler(0, None::<fn() -> bool>)?;
            *self.idle.lock().map_err(|_| QueryError::Execution)? = Some(connection);
        }
        result
    }

    fn read_rows(
        &self,
        statement: &mut Statement<'_>,
        params: Vec<Value>,
        deadline: Instant,
        stop: &AtomicBool,
    ) -> Result<QueryResult, QueryError> {
        validate_statement(statement)?;
        if statement.parameter_count() != params.len() {
            return Err(QueryError::Invalid);
        }
        let mut result = QueryResult {
            snapshot_id: self.policy.snapshot_id.clone(),
            columns: statement.column_names().map(str::to_owned).collect(),
            rows: Vec::new(),
        };
        let mut bytes = json_len(&result).map_err(|_| QueryError::Execution)?;
        let mut rows = statement.query(params_from_iter(params))?;
        while let Some(row) = rows.next()? {
            if result.rows.len() >= self.policy.max_rows {
                return Err(QueryError::Limit);
            }
            // Account for row brackets, the commas between columns and
            // the comma between this row and its predecessor.
            bytes += 1 + result.columns.len() + usize::from(!result.rows.is_empty());
            let mut cells = Vec::with_capacity(result.columns.len());
            for index in 0..result.columns.len() {
                // SQLite's progress handler cannot interrupt Rust encoding.
                check_progress(deadline, stop)?;
                // Preserve cell decoding errors even when the row is too large.
                let remaining = self.policy.max_bytes.saturating_sub(bytes);
                let Some(cell) = Cell::read(row.get_ref(index)?, remaining)? else {
                    bytes = self.policy.max_bytes + 1;
                    continue;
                };
                bytes += json_len(&cell).map_err(|_| QueryError::Execution)?;
                cells.push(cell);
            }
            if bytes > self.policy.max_bytes {
                return Err(QueryError::Limit);
            }
            result.rows.push(cells);
        }
        if bytes > self.policy.max_bytes {
            return Err(QueryError::Limit);
        }
        Ok(result)
    }
}

fn check_progress(deadline: Instant, stop: &AtomicBool) -> Result<(), QueryError> {
    if stop.load(Ordering::Relaxed) {
        return Err(QueryError::Cancelled);
    }
    if Instant::now() >= deadline {
        return Err(QueryError::Timeout);
    }
    Ok(())
}

struct CancelOnDrop(Arc<AtomicBool>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

fn connection(path: &Path, policy: &Policy) -> rusqlite::Result<(Connection, bool)> {
    let mut connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    connection.set_db_config(DbConfig::SQLITE_DBCONFIG_DEFENSIVE, true)?;
    connection.set_db_config(DbConfig::SQLITE_DBCONFIG_TRUSTED_SCHEMA, false)?;
    connection.pragma_update(None, "temp_store", "MEMORY")?;
    connection.pragma_update(None, "query_only", true)?;
    connection.set_limit(Limit::SQLITE_LIMIT_LENGTH, policy.max_bytes as i32)?;
    connection.set_limit(Limit::SQLITE_LIMIT_ATTACHED, 0)?;
    connection.set_limit(Limit::SQLITE_LIMIT_VARIABLE_NUMBER, PARAM_LIMIT as i32)?;
    // sqlite_stmt exposes prepared statements on this connection. Inspect
    // the registered modules before the authorizer disables all pragmas.
    // An unavailable or failed inventory also gets a fresh reader per call.
    let mut listed = false;
    let mut exposes_statements = false;
    let inventory = connection.pragma_query(None, "module_list", |row| {
        listed = true;
        exposes_statements |= row.get::<_, String>(0)?.eq_ignore_ascii_case("sqlite_stmt");
        Ok(())
    });
    let reusable = inventory.is_ok() && listed && !exposes_statements;
    if reusable {
        connection.set_prepared_statement_cache_capacity(policy.queries.len());
    }
    connection.authorizer(Some(|context: AuthContext<'_>| match context.action {
        AuthAction::Select | AuthAction::Read { .. } | AuthAction::Recursive => {
            Authorization::Allow
        }
        AuthAction::Function { function_name }
            if !function_name.eq_ignore_ascii_case("load_extension") =>
        {
            Authorization::Allow
        }
        _ => Authorization::Deny,
    }))?;
    Ok((connection, reusable))
}

fn validate_statement(statement: &Statement<'_>) -> rusqlite::Result<()> {
    if !statement.readonly() || !(1..=64).contains(&statement.column_count()) {
        return Err(rusqlite::Error::InvalidQuery);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        future::{poll_fn, Future},
        task::Poll,
    };

    fn reader(timeout_ms: u64) -> Result<Arc<Snapshot>> {
        let root = tempfile::tempdir()?;
        let source = root.path().join("source.sqlite");
        let policy = root.path().join("policy.json");
        let setup = Connection::open(&source)?;
        setup.execute("CREATE TABLE tasks(id INTEGER PRIMARY KEY)", [])?;
        drop(setup);
        fs::write(
            &policy,
            serde_json::json!({
                "snapshot_id":"read", "max_rows":1, "max_bytes":8192, "timeout_ms":timeout_ms,
                "queries":{
                    "slow":"WITH RECURSIVE seq(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM seq WHERE x<1000000000) SELECT SUM(x) FROM seq",
                    "fast":"SELECT 42"
                }
            })
            .to_string(),
        )?;
        Snapshot::open(&source, &policy)
    }

    fn request(name: &str) -> QueryRequest {
        QueryRequest {
            name: name.into(),
            params: Vec::new(),
        }
    }

    #[test]
    fn query_timeout_includes_waiting_for_a_blocking_thread() -> Result<()> {
        tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .max_blocking_threads(1)
            .build()?
            .block_on(async {
                let snapshot = reader(50)?;
                // Occupy the sole worker so SQLite cannot poll the deadline.
                let (release, held) = tokio::sync::oneshot::channel::<()>();
                let (started, ready) = tokio::sync::oneshot::channel();
                let worker = tokio::task::spawn_blocking(move || {
                    let _ = started.send(());
                    held.blocking_recv()
                });
                ready.await?;
                let result = tokio::time::timeout(
                    Duration::from_secs(2),
                    snapshot.clone().query(request("fast")),
                )
                .await;
                let still_admitted = snapshot.admission.available_permits() == 0;
                release.send(()).unwrap();
                worker.await??;
                assert!(matches!(result, Ok(Err(QueryError::Timeout))));
                assert!(still_admitted, "early release of the queued reader");
                let _permit =
                    tokio::time::timeout(Duration::from_secs(2), snapshot.admission.acquire())
                        .await??;
                Ok(())
            })
    }

    #[tokio::test]
    async fn dropping_an_admitted_query_leaves_the_reader_available() -> Result<()> {
        let snapshot = reader(5000)?;
        let reusable = snapshot.idle.lock().unwrap().is_some();
        let mut running = Box::pin(snapshot.clone().query(request("slow")));
        assert!(poll_fn(|cx| Poll::Ready(running.as_mut().poll(cx)))
            .await
            .is_pending());
        assert!(matches!(
            snapshot.clone().query(request("fast")).await,
            Err(QueryError::Busy)
        ));
        let deadline = Instant::now() + Duration::from_secs(10);
        while reusable && snapshot.idle.lock().unwrap().is_some() {
            assert!(Instant::now() < deadline, "query did not reach SQLite");
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        drop(running);
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            match snapshot.clone().query(request("fast")).await {
                Err(QueryError::Busy) => {
                    assert!(
                        Instant::now() < deadline,
                        "cancellation did not release admission"
                    );
                    tokio::time::sleep(Duration::from_millis(1)).await;
                }
                result => {
                    assert!(matches!(&result?.rows[0][0], Cell::Integer(value) if value == "42"));
                    break;
                }
            }
        }
        Ok(())
    }
}
