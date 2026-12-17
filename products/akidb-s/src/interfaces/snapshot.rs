use std::{
    collections::BTreeMap,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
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

    fn read(value: ValueRef<'_>) -> Result<Self, QueryError> {
        Ok(match value {
            ValueRef::Null => Self::Null,
            ValueRef::Integer(value) => Self::Integer(value.to_string()),
            ValueRef::Real(value) if value.is_finite() => Self::Real(value),
            ValueRef::Real(_) => return Err(QueryError::Execution),
            ValueRef::Text(value) => Self::Text(
                std::str::from_utf8(value)
                    .map_err(|_| QueryError::Execution)?
                    .to_owned(),
            ),
            ValueRef::Blob(value) => Self::Blob(STANDARD.encode(value)),
        })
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

pub struct Snapshot {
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
        let connection = connection(&path, policy.max_bytes)?;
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
            let statement = prepare(&connection, sql).context("INVALID_QUERY_POLICY")?;
            queries.push(RegisteredQuery {
                name: name.clone(),
                parameter_count: statement.parameter_count(),
            });
        }
        let catalog = Catalog {
            snapshot_id: policy.snapshot_id.clone(),
            queries,
        };
        ensure!(
            serde_json::to_vec(&catalog)?.len() <= policy.max_bytes,
            "INVALID_POLICY"
        );
        Ok(Arc::new(Self {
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
        if serde_json::to_vec(&request.params)
            .map_err(|_| QueryError::Invalid)?
            .len()
            > REQUEST_LIMIT
            || request.params.len() > PARAM_LIMIT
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
        let output = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            self.read(request, deadline, stop)
        })
        .await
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
        let mut connection = connection(&self.path, self.policy.max_bytes)?;
        let cancelled = stop.clone();
        connection.progress_handler(
            500,
            Some(move || cancelled.load(Ordering::Relaxed) || Instant::now() >= deadline),
        )?;
        let mut statement = prepare(&connection, sql)?;
        if statement.parameter_count() != params.len() {
            return Err(QueryError::Invalid);
        }
        let mut result = QueryResult {
            snapshot_id: self.policy.snapshot_id.clone(),
            columns: statement.column_names().map(str::to_owned).collect(),
            rows: Vec::new(),
        };
        let mut bytes = serde_json::to_vec(&result)
            .map_err(|_| QueryError::Execution)?
            .len();
        let mut rows = statement.query(params_from_iter(params))?;
        while let Some(row) = rows.next()? {
            if stop.load(Ordering::Relaxed) {
                return Err(QueryError::Cancelled);
            }
            if Instant::now() >= deadline {
                return Err(QueryError::Timeout);
            }
            if result.rows.len() >= self.policy.max_rows {
                return Err(QueryError::Limit);
            }
            let cells = (0..result.columns.len())
                .map(|index| Cell::read(row.get_ref(index)?))
                .collect::<Result<Vec<_>, _>>()?;
            bytes += serde_json::to_vec(&cells)
                .map_err(|_| QueryError::Execution)?
                .len()
                + usize::from(!result.rows.is_empty());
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

struct CancelOnDrop(Arc<AtomicBool>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

fn connection(path: &Path, max_bytes: usize) -> rusqlite::Result<Connection> {
    let mut connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    connection.set_db_config(DbConfig::SQLITE_DBCONFIG_DEFENSIVE, true)?;
    connection.set_db_config(DbConfig::SQLITE_DBCONFIG_TRUSTED_SCHEMA, false)?;
    connection.pragma_update(None, "temp_store", "MEMORY")?;
    connection.pragma_update(None, "query_only", true)?;
    connection.set_limit(Limit::SQLITE_LIMIT_LENGTH, max_bytes as i32)?;
    connection.set_limit(Limit::SQLITE_LIMIT_ATTACHED, 0)?;
    connection.set_limit(Limit::SQLITE_LIMIT_VARIABLE_NUMBER, PARAM_LIMIT as i32)?;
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
    Ok(connection)
}

fn prepare<'a>(connection: &'a Connection, sql: &str) -> rusqlite::Result<Statement<'a>> {
    let statement = connection.prepare(sql)?;
    if !statement.readonly() || !(1..=64).contains(&statement.column_count()) {
        return Err(rusqlite::Error::InvalidQuery);
    }
    Ok(statement)
}
