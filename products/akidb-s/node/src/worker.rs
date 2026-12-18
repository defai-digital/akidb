//! Engine work runs off the JavaScript thread. A database-level call gets a
//! short-lived thread. A session owns one thread for its whole life, which
//! keeps the borrowed transaction guard on that thread's stack.

use crate::{
    error::{Failure, IO, MISUSE, PANIC},
    value::{self, Table},
    NativeSession, RowSet,
};
use akidb_s::{
    turso::{self, params::Params, transaction::TransactionBehavior},
    Database, Session, Transaction,
};
use futures_executor::block_on;
use napi::{
    bindgen_prelude::{External, Object, ToNapiValue},
    Env, JsDeferred,
};
use std::{
    panic::{catch_unwind, AssertUnwindSafe},
    sync::{
        mpsc::{Receiver, Sender},
        Arc, Mutex,
    },
    thread,
    time::Duration,
};

type Resolver<T> = Box<dyn FnOnce(Env) -> napi::Result<T> + Send>;

/// The promise side of one call. It settles exactly once. Dropping an
/// unsettled reply rejects the promise, so a lost command cannot hang a caller.
pub(crate) struct Reply<T: ToNapiValue + 'static> {
    deferred: Option<JsDeferred<T, Resolver<T>>>,
    owner: &'static str,
}

impl<T: ToNapiValue + 'static> Reply<T> {
    pub(crate) fn new<'env>(
        env: &'env Env,
        owner: &'static str,
    ) -> napi::Result<(Self, Object<'env>)> {
        let (deferred, promise) = env.create_deferred::<T, Resolver<T>>()?;
        let reply = Self {
            deferred: Some(deferred),
            owner,
        };
        Ok((reply, promise))
    }

    /// `make` runs on the JavaScript thread.
    pub(crate) fn resolve(mut self, make: impl FnOnce(Env) -> napi::Result<T> + Send + 'static) {
        if let Some(deferred) = self.deferred.take() {
            deferred.resolve(Box::new(make));
        }
    }

    pub(crate) fn reject(mut self, failure: Failure) {
        if let Some(deferred) = self.deferred.take() {
            deferred.reject(failure.into_napi());
        }
    }
}

impl<T: ToNapiValue + 'static> Drop for Reply<T> {
    fn drop(&mut self) {
        if let Some(deferred) = self.deferred.take() {
            deferred.reject(Failure::closed(self.owner).into_napi());
        }
    }
}

pub(crate) struct Panicked;

fn attempt<T>(work: impl FnOnce() -> Result<T, Failure>) -> Result<Result<T, Failure>, Panicked> {
    catch_unwind(AssertUnwindSafe(work)).map_err(|_| Panicked)
}

/// Settle a reply. A panic leaves the engine state unknown: report it and
/// tell the caller to stop using the handle.
fn settle<T: Send + 'static, R: ToNapiValue + 'static>(
    reply: Reply<R>,
    outcome: Result<Result<T, Failure>, Panicked>,
    make: impl FnOnce(T, Env) -> napi::Result<R> + Send + 'static,
) -> Result<(), Panicked> {
    match outcome {
        Ok(Ok(value)) => reply.resolve(move |env| make(value, env)),
        Ok(Err(failure)) => reply.reject(failure),
        Err(Panicked) => {
            reply.reject(panicked());
            return Err(Panicked);
        }
    }
    Ok(())
}

fn panicked() -> Failure {
    Failure::new(PANIC, "the engine panicked, reopen the database")
}

/// Report a failed thread spawn as an I/O failure, keeping the OS error text.
fn spawn_failure(error: &std::io::Error) -> Failure {
    Failure::new(IO, format!("a worker thread could not be started: {error}"))
}

/// A reply shared with the worker thread until it takes it. Keeping the reply
/// outside the thread closure lets a failed spawn reject the promise with the
/// spawn error instead of dropping the reply as if the handle were closed.
type SharedReply<T> = Arc<Mutex<Option<Reply<T>>>>;

fn share_reply<T: ToNapiValue + 'static>(reply: Reply<T>) -> (SharedReply<T>, SharedReply<T>) {
    let shared: SharedReply<T> = Arc::new(Mutex::new(Some(reply)));
    (Arc::clone(&shared), shared)
}

fn take_reply<T: ToNapiValue + 'static>(shared: &SharedReply<T>) -> Reply<T> {
    shared
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .take()
        .expect("the reply is settled once")
}

/// Run one database-level call on its own thread and return its promise.
pub(crate) fn operation<'env, T: Send + 'static, R: ToNapiValue + 'static>(
    env: &'env Env,
    work: impl FnOnce() -> Result<T, Failure> + Send + 'static,
    make: impl FnOnce(T, Env) -> napi::Result<R> + Send + 'static,
) -> napi::Result<Object<'env>> {
    let (reply, promise) = Reply::new(env, "the database")?;
    let (caller, worker) = share_reply(reply);
    let spawned = thread::Builder::new()
        .name("akidb-s-op".into())
        .spawn(move || {
            let reply = take_reply(&worker);
            let _ = settle(reply, attempt(work), make);
        });
    if let Err(error) = spawned {
        take_reply(&caller).reject(spawn_failure(&error));
    }
    Ok(promise)
}

/// Drop a database handle off the calling thread. If no thread can start,
/// the closure is dropped and the handle is released on the calling thread.
/// No promise reports this drop, so there is nothing to reject.
pub(crate) fn release(db: Database) {
    let _ = thread::Builder::new()
        .name("akidb-s-op".into())
        .spawn(move || drop(db));
}

pub(crate) fn rejected<'env>(env: &'env Env, failure: Failure) -> napi::Result<Object<'env>> {
    let (reply, promise) = Reply::<()>::new(env, "the handle")?;
    reply.reject(failure);
    Ok(promise)
}

/// Statements, valid inside and outside a transaction.
pub(crate) enum Work {
    Execute {
        sql: String,
        params: Params,
        reply: Reply<f64>,
    },
    Query {
        sql: String,
        params: Params,
        bigint: bool,
        reply: Reply<RowSet>,
    },
    ExecuteBatch {
        sql: String,
        reply: Reply<()>,
    },
    BusyTimeout {
        duration: Duration,
        reply: Reply<()>,
    },
}

impl Work {
    fn reject(self, failure: Failure) {
        match self {
            Self::Execute { reply, .. } => reply.reject(failure),
            Self::Query { reply, .. } => reply.reject(failure),
            Self::ExecuteBatch { reply, .. } | Self::BusyTimeout { reply, .. } => {
                reply.reject(failure)
            }
        }
    }
}

/// `scope` names the transaction a command belongs to. Zero means none.
/// The thread refuses a command whose scope is not the current one, so a
/// statement can never run inside or outside a transaction by accident.
pub(crate) enum Command {
    Work {
        scope: u32,
        work: Work,
    },
    Begin {
        immediate: bool,
        scope: u32,
        reply: Reply<()>,
    },
    Commit {
        scope: u32,
        reply: Reply<()>,
    },
    Rollback {
        scope: u32,
        reply: Reply<()>,
    },
    Close(Reply<()>),
}

fn wrong_scope(scope: u32) -> Failure {
    Failure::new(
        MISUSE,
        if scope == 0 {
            "a transaction is active on this session"
        } else {
            "the transaction is not active"
        },
    )
}

async fn read(session: &Session, sql: &str, params: Params) -> turso::Result<Table> {
    let mut cursor = session.query(sql, params).await?;
    let columns = cursor.column_names();
    let mut rows = Vec::new();
    while let Some(row) = cursor.next().await? {
        rows.push(value::cells(&row)?);
    }
    Ok(Table { columns, rows })
}

fn work(session: &Session, work: Work) -> Result<(), Panicked> {
    match work {
        Work::Execute { sql, params, reply } => {
            let outcome = attempt(|| Ok(block_on(session.execute(&sql, params))?));
            settle(reply, outcome, |changes, _| Ok(changes as f64))
        }
        Work::Query {
            sql,
            params,
            bigint,
            reply,
        } => {
            let outcome = attempt(|| {
                let table = block_on(read(session, &sql, params))?;
                value::check_range(&table.rows, bigint)?;
                Ok(table)
            });
            settle(reply, outcome, move |table, _| {
                Ok(RowSet {
                    columns: table.columns,
                    rows: value::rows(table.rows, bigint),
                })
            })
        }
        Work::ExecuteBatch { sql, reply } => {
            let outcome = attempt(|| Ok(block_on(session.execute_batch(&sql))?));
            settle(reply, outcome, |(), _| Ok(()))
        }
        Work::BusyTimeout { duration, reply } => {
            let outcome = attempt(|| Ok(session.busy_timeout(duration)?));
            settle(reply, outcome, |(), _| Ok(()))
        }
    }
}

enum Next {
    Continue,
    /// The handle is gone or the engine panicked. Drop everything.
    Stop,
    Close(Reply<()>),
}

/// Serve commands against an open guard until it is finished. Leaving
/// without commit or rollback drops the guard, which discards its connection.
fn transaction(tx: Transaction<'_>, current: u32, commands: &Receiver<Command>) -> Next {
    loop {
        let Ok(command) = commands.recv() else {
            return Next::Stop;
        };
        match command {
            Command::Work {
                scope,
                work: statement,
            } if scope == current => {
                if work(&tx, statement).is_err() {
                    return Next::Stop;
                }
            }
            Command::Work { scope, work } => work.reject(wrong_scope(scope)),
            Command::Begin { reply, .. } => {
                reply.reject(Failure::new(MISUSE, "a transaction is already active"));
            }
            Command::Commit { scope, reply } if scope == current => {
                let outcome = attempt(|| Ok(block_on(tx.commit())?));
                return next(settle(reply, outcome, |(), _| Ok(())));
            }
            Command::Rollback { scope, reply } if scope == current => {
                let outcome = attempt(|| Ok(block_on(tx.rollback())?));
                return next(settle(reply, outcome, |(), _| Ok(())));
            }
            Command::Commit { scope, reply } | Command::Rollback { scope, reply } => {
                reply.reject(wrong_scope(scope));
            }
            Command::Close(reply) => {
                drop(tx);
                return Next::Close(reply);
            }
        }
    }
}

fn next(settled: Result<(), Panicked>) -> Next {
    match settled {
        Ok(()) => Next::Continue,
        Err(Panicked) => Next::Stop,
    }
}

async fn begin(session: &mut Session, immediate: bool) -> turso::Result<Transaction<'_>> {
    if immediate {
        session
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .await
    } else {
        session.transaction().await
    }
}

/// The body of a session thread. `sender` becomes the JavaScript handle.
fn serve(
    db: Database,
    sender: Sender<Command>,
    commands: Receiver<Command>,
    ready: Reply<External<NativeSession>>,
) {
    // The session owns the connection. Release the startup handle before
    // acknowledging readiness so close only needs to drop the session.
    let mut session = match attempt(move || Ok(block_on(db.connect())?)) {
        Ok(Ok(session)) => session,
        Ok(Err(failure)) => return ready.reject(failure),
        Err(Panicked) => return ready.reject(panicked()),
    };
    ready.resolve(move |_| Ok(External::new(NativeSession::new(sender))));
    while let Ok(command) = commands.recv() {
        match command {
            Command::Work {
                scope: 0,
                work: statement,
            } => {
                if work(&session, statement).is_err() {
                    return;
                }
            }
            Command::Work { scope, work } => work.reject(wrong_scope(scope)),
            Command::Begin {
                scope: 0, reply, ..
            } => {
                reply.reject(Failure::new(MISUSE, "expected a transaction scope"));
            }
            Command::Begin {
                immediate,
                scope,
                reply,
            } => {
                let tx = match attempt(|| Ok(block_on(begin(&mut session, immediate))?)) {
                    Ok(Ok(tx)) => {
                        reply.resolve(|_| Ok(()));
                        tx
                    }
                    Ok(Err(failure)) => {
                        reply.reject(failure);
                        continue;
                    }
                    Err(Panicked) => return reply.reject(panicked()),
                };
                match transaction(tx, scope, &commands) {
                    Next::Continue => {}
                    Next::Stop => return,
                    Next::Close(reply) => {
                        drop(session);
                        reply.resolve(|_| Ok(()));
                        return;
                    }
                }
            }
            Command::Commit { reply, .. } | Command::Rollback { reply, .. } => {
                reply.reject(Failure::new(MISUSE, "the transaction is not active"));
            }
            Command::Close(reply) => {
                // Release the connection before the caller sees the close.
                drop(session);
                reply.resolve(|_| Ok(()));
                return;
            }
        }
    }
}

/// Start a session thread. The promise resolves to the session handle.
pub(crate) fn session<'env>(env: &'env Env, db: Database) -> napi::Result<Object<'env>> {
    let (ready, promise) = Reply::new(env, "the session")?;
    let (sender, commands) = std::sync::mpsc::channel();
    let (caller, worker) = share_reply(ready);
    let spawned = thread::Builder::new()
        .name("akidb-s-session".into())
        .spawn(move || {
            let ready = take_reply(&worker);
            serve(db, sender, commands, ready);
        });
    if let Err(error) = spawned {
        take_reply(&caller).reject(spawn_failure(&error));
    }
    Ok(promise)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io;

    #[test]
    fn spawn_failure_is_reported_as_io() {
        let cause = io::Error::other("resource temporarily unavailable");
        let error = spawn_failure(&cause).into_napi();
        assert!(
            error.reason.starts_with("AKIDB_S_IO: "),
            "unexpected reason: {}",
            error.reason
        );
        assert!(
            error.reason.contains("worker thread could not be started"),
            "unexpected reason: {}",
            error.reason
        );
        assert!(
            error.reason.contains("resource temporarily unavailable"),
            "unexpected reason: {}",
            error.reason
        );
    }
}
