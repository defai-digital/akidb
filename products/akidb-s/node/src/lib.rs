//! Node.js binding for the AkiDB-S managed MVCC API. The private adapter in
//! `native.js` binds typed handles. `index.js` validates the public arguments
//! and gives errors their codes.

mod error;
mod value;
mod worker;

use akidb_s::{rusqlite, turso::params::Params, Database, WritePolicy};
use error::{Failure, INVALID_ARGUMENT, UNSUPPORTED};
use futures_executor::block_on;
use napi::{
    bindgen_prelude::{Either, External, Null, Object, PromiseRaw, ToNapiValue},
    Env, JsValue,
};
use napi_derive::napi;
use std::{
    sync::{
        mpsc::{SendError, Sender},
        Mutex, PoisonError,
    },
    time::Duration,
};
use value::{JsCell, JsParam, JsRowid};
use worker::{operation, rejected, Command, Reply, Work};

#[napi(object, object_to_js = false)]
pub struct NativeStatement {
    pub sql: String,
    /// `null` or absent for positional values.
    pub names: Option<Either<Vec<String>, Null>>,
    pub values: Vec<JsParam>,
}

#[napi(object, object_from_js = false)]
pub struct RowSet {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<JsCell>>,
}

#[napi(object, object_from_js = false)]
pub struct BatchItem {
    pub changes: f64,
    pub last_insert_rowid: JsRowid,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<JsCell>>,
}

/// The wait for a lock on an import source, as the library uses elsewhere.
const SOURCE_BUSY_TIMEOUT: Duration = Duration::from_secs(5);

fn with_policy(db: Database, immediate: bool) -> Database {
    if immediate {
        db.with_write_policy(WritePolicy::Immediate)
    } else {
        db
    }
}

#[napi]
pub fn open_database<'env>(
    env: &'env Env,
    path: String,
    create: bool,
    immediate: bool,
) -> napi::Result<Object<'env>> {
    operation(
        env,
        move || {
            let db = block_on(async {
                if create {
                    Database::open(&path).await
                } else {
                    Database::open_existing(&path).await
                }
            })?;
            Ok(with_policy(db, immediate))
        },
        |db, _| Ok(External::new(NativeDatabase::new(db))),
    )
}

/// Import a stock SQLite file. The source is opened read-only and is never
/// created or modified. Conversion runs on a private copy.
#[napi]
pub fn import_sqlite<'env>(
    env: &'env Env,
    source: String,
    destination: String,
    immediate: bool,
) -> napi::Result<Object<'env>> {
    operation(
        env,
        move || {
            if source.is_empty() || source.starts_with(":memory:") || source.starts_with("file:") {
                return Err(Failure::new(
                    UNSUPPORTED,
                    "expected a local SQLite filename",
                ));
            }
            // Read-only: closing this connection must not checkpoint a WAL
            // source or change the file in any other way.
            let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
                | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
            let connection = rusqlite::Connection::open_with_flags(&source, flags)
                .and_then(|connection| {
                    connection.busy_timeout(SOURCE_BUSY_TIMEOUT)?;
                    Ok(connection)
                })
                .map_err(akidb_s::Error::from)?;
            let db = block_on(Database::import_sqlite(&connection, &destination))?;
            Ok(with_policy(db, immediate))
        },
        |db, _| Ok(External::new(NativeDatabase::new(db))),
    )
}

#[napi]
pub fn verify_backup<'env>(env: &'env Env, path: String) -> napi::Result<Object<'env>> {
    operation(
        env,
        move || Ok(block_on(Database::verify_backup(&path))?),
        |(), _| Ok(()),
    )
}

#[napi]
pub fn restore<'env>(
    env: &'env Env,
    source: String,
    destination: String,
) -> napi::Result<Object<'env>> {
    operation(
        env,
        move || Ok(block_on(Database::restore(&source, &destination))?),
        |(), _| Ok(()),
    )
}

/// One statement result of a batch, read into plain data on the worker.
struct Batch {
    changes: u64,
    rowid: Option<i64>,
    table: value::Table,
}

// Use the typed External conversion for both handles. It checks the
// external pointer and TypeId before borrowing. No JS receiver is unwrapped
// as a Rust class, and no borrowed handle crosses the call boundary.
pub struct NativeDatabase {
    db: Mutex<Option<Database>>,
}

// Closing the last handle can touch the file, so it never happens on the
// JavaScript thread, not even when the object is garbage collected.
impl Drop for NativeDatabase {
    fn drop(&mut self) {
        let db = self.db.get_mut().unwrap_or_else(PoisonError::into_inner);
        if let Some(db) = db.take() {
            worker::release(db);
        }
    }
}

impl NativeDatabase {
    fn new(db: Database) -> Self {
        Self {
            db: Mutex::new(Some(db)),
        }
    }

    fn clone_database(&self) -> Result<Database, Failure> {
        self.db
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
            .ok_or_else(|| Failure::closed("the database"))
    }
}

#[napi]
pub mod database {
    use super::*;

    #[napi]
    pub fn connect<'env>(
        handle: &External<NativeDatabase>,
        env: &'env Env,
    ) -> napi::Result<Object<'env>> {
        match handle.clone_database() {
            Ok(db) => worker::session(env, db),
            Err(failure) => rejected(env, failure),
        }
    }

    #[napi]
    pub fn write_batch<'env>(
        handle: &External<NativeDatabase>,
        env: &'env Env,
        statements: Vec<NativeStatement>,
        max_retries: u32,
        bigint: bool,
    ) -> napi::Result<Object<'env>> {
        let prepared = handle.clone_database().and_then(|db| {
            let retries = u8::try_from(max_retries)
                .map_err(|_| Failure::new(INVALID_ARGUMENT, "expected at most 255 retries"))?;
            let statements = statements
                .into_iter()
                .map(|s| {
                    let names = match s.names {
                        Some(Either::A(names)) => Some(names),
                        _ => None,
                    };
                    Ok((s.sql, value::params(names, s.values)?))
                })
                .collect::<Result<Vec<(String, Params)>, Failure>>()?;
            Ok((db, retries, statements))
        });
        let (db, retries, statements) = match prepared {
            Ok(prepared) => prepared,
            Err(failure) => return rejected(env, failure),
        };
        if statements.is_empty() {
            drop(db);
            return PromiseRaw::resolve(env, Vec::<BatchItem>::new())?.coerce_to_object();
        }
        operation(
            env,
            move || {
                let results = block_on(db.write_batch(statements, retries))?;
                let mut batches = Vec::with_capacity(results.len());
                for result in &results {
                    let rows = result
                        .rows()
                        .iter()
                        .map(value::cells)
                        .collect::<Result<Vec<_>, _>>()?;
                    value::check_range(&rows, bigint)?;
                    batches.push(Batch {
                        changes: result.rows_affected(),
                        rowid: result.last_insert_rowid(),
                        table: value::Table {
                            columns: result.columns().iter().map(|c| c.name().into()).collect(),
                            rows,
                        },
                    });
                }
                Ok(batches)
            },
            move |batches, _| {
                Ok(batches
                    .into_iter()
                    .map(|batch| BatchItem {
                        changes: batch.changes as f64,
                        last_insert_rowid: value::rowid(batch.rowid, bigint),
                        columns: batch.table.columns,
                        rows: value::rows(batch.table.rows, bigint),
                    })
                    .collect::<Vec<_>>())
            },
        )
    }

    #[napi]
    pub fn backup<'env>(
        handle: &External<NativeDatabase>,
        env: &'env Env,
        destination: String,
    ) -> napi::Result<Object<'env>> {
        match handle.clone_database() {
            Ok(db) => operation(
                env,
                move || Ok(block_on(db.backup(&destination))?),
                |(), _| Ok(()),
            ),
            Err(failure) => rejected(env, failure),
        }
    }

    #[napi]
    pub fn export_sqlite<'env>(
        handle: &External<NativeDatabase>,
        env: &'env Env,
        destination: String,
    ) -> napi::Result<Object<'env>> {
        match handle.clone_database() {
            Ok(db) => operation(
                env,
                move || Ok(block_on(db.export_sqlite(&destination))?),
                |(), _| Ok(()),
            ),
            Err(failure) => rejected(env, failure),
        }
    }

    /// Release this handle. Sessions keep the engine open until they close.
    #[napi]
    pub fn close<'env>(
        handle: &External<NativeDatabase>,
        env: &'env Env,
    ) -> napi::Result<Object<'env>> {
        let db = handle
            .db
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        // Closing the last handle can touch the file. Do it off this thread.
        operation(
            env,
            move || {
                drop(db);
                Ok(())
            },
            |(), _| Ok(()),
        )
    }
}

pub struct NativeSession {
    sender: Mutex<Option<Sender<Command>>>,
}

impl NativeSession {
    pub(crate) fn new(sender: Sender<Command>) -> Self {
        Self {
            sender: Mutex::new(Some(sender)),
        }
    }

    /// Queue one command. A command that cannot be delivered is dropped,
    /// which rejects its promise as closed.
    fn send<'env, T: ToNapiValue + 'static>(
        &self,
        env: &'env Env,
        build: impl FnOnce(Reply<T>) -> Result<Command, (Reply<T>, Failure)>,
    ) -> napi::Result<Object<'env>> {
        let (reply, promise) = Reply::new(env, "the session")?;
        let sender = self.sender.lock().unwrap_or_else(PoisonError::into_inner);
        match (sender.as_ref(), build(reply)) {
            (Some(sender), Ok(command)) => drop(sender.send(command)),
            (_, Err((reply, failure))) => reply.reject(failure),
            (None, Ok(command)) => drop(command),
        }
        Ok(promise)
    }

    fn statement<'env, T: ToNapiValue + 'static>(
        &self,
        env: &'env Env,
        scope: u32,
        names: Option<Vec<String>>,
        values: Vec<JsParam>,
        build: impl FnOnce(Params, Reply<T>) -> Work,
    ) -> napi::Result<Object<'env>> {
        // Copy every value out of JavaScript memory first. Creating the
        // promise below can run JavaScript, which could change a buffer.
        let params = value::params(names, values);
        self.send(env, |reply| match params {
            Ok(params) => Ok(Command::Work {
                scope,
                work: build(params, reply),
            }),
            Err(failure) => Err((reply, failure)),
        })
    }
}

#[napi]
pub mod session {
    use super::*;

    #[napi]
    pub fn execute<'env>(
        handle: &External<NativeSession>,
        env: &'env Env,
        sql: String,
        names: Option<Vec<String>>,
        values: Vec<JsParam>,
        scope: u32,
    ) -> napi::Result<Object<'env>> {
        handle.statement(env, scope, names, values, |params, reply| Work::Execute {
            sql,
            params,
            reply,
        })
    }

    #[napi]
    pub fn query<'env>(
        handle: &External<NativeSession>,
        env: &'env Env,
        sql: String,
        names: Option<Vec<String>>,
        values: Vec<JsParam>,
        bigint: bool,
        scope: u32,
    ) -> napi::Result<Object<'env>> {
        handle.statement(env, scope, names, values, |params, reply| Work::Query {
            sql,
            params,
            bigint,
            reply,
        })
    }

    #[napi]
    pub fn execute_batch<'env>(
        handle: &External<NativeSession>,
        env: &'env Env,
        sql: String,
        scope: u32,
    ) -> napi::Result<Object<'env>> {
        handle.send(env, |reply| {
            Ok(Command::Work {
                scope,
                work: Work::ExecuteBatch { sql, reply },
            })
        })
    }

    #[napi]
    pub fn set_busy_timeout<'env>(
        handle: &External<NativeSession>,
        env: &'env Env,
        ms: f64,
    ) -> napi::Result<Object<'env>> {
        handle.send(env, |reply| {
            if !(0.0..=f64::from(u32::MAX)).contains(&ms) {
                let failure =
                    Failure::new(INVALID_ARGUMENT, "expected milliseconds from 0 to 2^32-1");
                return Err((reply, failure));
            }
            let duration = Duration::from_millis(ms as u64);
            Ok(Command::Work {
                scope: 0,
                work: Work::BusyTimeout { duration, reply },
            })
        })
    }

    #[napi]
    pub fn begin<'env>(
        handle: &External<NativeSession>,
        env: &'env Env,
        immediate: bool,
        scope: u32,
    ) -> napi::Result<Object<'env>> {
        handle.send(env, |reply| {
            Ok(Command::Begin {
                immediate,
                scope,
                reply,
            })
        })
    }

    #[napi]
    pub fn commit<'env>(
        handle: &External<NativeSession>,
        env: &'env Env,
        scope: u32,
    ) -> napi::Result<Object<'env>> {
        handle.send(env, |reply| Ok(Command::Commit { scope, reply }))
    }

    #[napi]
    pub fn rollback<'env>(
        handle: &External<NativeSession>,
        env: &'env Env,
        scope: u32,
    ) -> napi::Result<Object<'env>> {
        handle.send(env, |reply| Ok(Command::Rollback { scope, reply }))
    }

    /// Discard any open transaction and release the connection. Idempotent.
    #[napi]
    pub fn close<'env>(
        handle: &External<NativeSession>,
        env: &'env Env,
    ) -> napi::Result<Object<'env>> {
        let (reply, promise) = Reply::<()>::new(env, "the session")?;
        let sender = handle
            .sender
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        match sender {
            // Already closed. Settle the promise this call returns.
            None => reply.resolve(|_| Ok(())),
            Some(sender) => {
                // Once sent, the thread settles the reply after the session
                // is gone. If the thread has already ended, nothing is left
                // to close.
                if let Err(SendError(Command::Close(reply))) = sender.send(Command::Close(reply)) {
                    reply.resolve(|_| Ok(()));
                }
            }
        }
        Ok(promise)
    }
}
