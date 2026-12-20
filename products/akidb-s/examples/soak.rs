//! Exercise the public application APIs with bounded-size data and live backups.
//! Run scripts/qualify-soak.py to also bind the report to the source and binary.
use akidb_s::{
    is_contention, open_existing, rusqlite, turso, Database, Error, Session, WritePolicy,
};
use anyhow::{bail, ensure, Context, Result};
use futures_executor::block_on;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant, SystemTime},
};

const WRITERS: usize = 4;
const SETUP: &str = "CREATE TABLE ledger(id INTEGER PRIMARY KEY, a INTEGER, b INTEGER);
    INSERT INTO ledger VALUES(1,0,0),(2,0,0),(3,0,0),(4,0,0);";
const REFERENCES: &str = "CREATE TABLE rejected(k INTEGER REFERENCES ledger(id));
    CREATE TABLE deferred(k INTEGER REFERENCES ledger(id) DEFERRABLE INITIALLY DEFERRED);";
const INDEPENDENT: &str = "CREATE TABLE rejected(k INTEGER CHECK(k>0));
    CREATE TABLE deferred(k INTEGER);";
const FIRST: &str = "UPDATE ledger SET a=a+1 WHERE id=?1";
const SECOND: &str = "UPDATE ledger SET b=b+1 WHERE id=?1";
const INVALID: &str = "INSERT INTO rejected VALUES(0)";
const DEFERRED: &str = "INSERT INTO deferred VALUES(0)";
const STATE: &str = "SELECT id,a,b,(SELECT count(*) FROM rejected),(SELECT count(*) FROM deferred)
                     FROM ledger ORDER BY id";

#[derive(Clone, Copy)]
enum Profile {
    Sqlite,
    Concurrent,
    Immediate,
    ForeignKeys,
}

impl Profile {
    fn name(self) -> &'static str {
        match self {
            Self::Sqlite => "sqlite",
            Self::Concurrent => "mvcc-concurrent",
            Self::Immediate => "mvcc-immediate",
            Self::ForeignKeys => "mvcc-foreign-keys",
        }
    }

    fn references(self) -> bool {
        matches!(self, Self::Sqlite | Self::ForeignKeys)
    }
}

enum Store {
    Sqlite(PathBuf),
    Mvcc(Database),
}

enum Client {
    Sqlite(rusqlite::Connection),
    Mvcc(Session),
}

impl Store {
    fn create(profile: Profile, path: &Path) -> Result<Self> {
        let extra = if profile.references() {
            REFERENCES
        } else {
            INDEPENDENT
        };
        let sql = format!("{SETUP}{extra}");
        if matches!(profile, Profile::Sqlite) {
            akidb_s::open(path)?.execute_batch(&sql)?;
            return Ok(Self::Sqlite(path.to_owned()));
        }
        let mut db = block_on(Database::open(path))?;
        if matches!(profile, Profile::Immediate) {
            db = db.with_write_policy(WritePolicy::Immediate);
        }
        block_on(async { db.connect().await?.execute_batch(&sql).await })?;
        Ok(Self::Mvcc(db))
    }

    fn connect(&self) -> Result<Client> {
        match self {
            Self::Sqlite(path) => Ok(Client::Sqlite(open_existing(path)?)),
            Self::Mvcc(db) => Ok(Client::Mvcc(block_on(db.connect())?)),
        }
    }

    fn snapshot(&self, observer: &Client, previous: &mut [i64; WRITERS]) -> Result<bool> {
        let dir = tempfile::tempdir()?;
        let backup = dir.path().join("backup.db");
        let restore = dir.path().join("restore.db");
        let result = match (self, observer) {
            (Self::Sqlite(_), Client::Sqlite(c)) => akidb_s::backup(c, &backup),
            (Self::Mvcc(db), _) => block_on(db.backup(&backup)),
            _ => unreachable!(),
        };
        match result {
            Err(Error::Busy) => (),
            Err(Error::Turso(ref err)) if is_contention(err) => (),
            Err(err) => return Err(err.into()),
            Ok(()) => {
                let client = match self {
                    Self::Sqlite(_) => {
                        akidb_s::restore(&backup, &restore)?;
                        Client::Sqlite(open_existing(restore)?)
                    }
                    Self::Mvcc(_) => block_on(async {
                        Database::restore(&backup, &restore).await?;
                        let db = Database::open_existing(restore).await?;
                        Ok::<_, Error>(Client::Mvcc(db.connect().await?))
                    })?,
                };
                client.audit(previous)?;
                return Ok(true);
            }
        }
        ensure!(!backup.exists(), "busy backup was published");
        Ok(false)
    }
}

#[derive(Clone, Copy)]
enum Outcome {
    Commit,
    Rollback,
    RejectNow,
    RejectAtCommit,
}

fn sqlite_constraint(error: &rusqlite::Error) -> bool {
    error.sqlite_error_code() == Some(rusqlite::ErrorCode::ConstraintViolation)
}

impl Client {
    fn audit(&self, previous: &mut [i64; WRITERS]) -> Result<()> {
        let mut seen = 0;
        let mut check = |id: i64, a: i64, b: i64, invalid: i64, late: i64| -> Result<()> {
            ensure!(
                seen < WRITERS && id == seen as i64 + 1,
                "unexpected ledger row {id}"
            );
            ensure!(
                a == b && a >= previous[seen],
                "partial or stale row {id} ({a}, {b})"
            );
            ensure!(invalid == 0 && late == 0, "rejected rows became visible");
            previous[seen] = a;
            seen += 1;
            Ok(())
        };
        match self {
            Self::Sqlite(c) => {
                let mut statement = c.prepare_cached(STATE)?;
                let mut cursor = statement.query([])?;
                while let Some(r) = cursor.next()? {
                    check(r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)?;
                }
            }
            Self::Mvcc(c) => block_on(async {
                let mut cursor = c.query(STATE, ()).await?;
                while let Some(r) = cursor.next().await? {
                    check(r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)?;
                }
                Ok::<_, anyhow::Error>(())
            })?,
        }
        ensure!(seen == WRITERS, "missing ledger rows");
        Ok(())
    }

    // Only retry a failed begin. Once a write starts, an unexpected error or
    // ambiguous commit fails the test instead of replaying the operation.
    fn attempt(&mut self, id: i64, outcome: Outcome) -> Result<bool> {
        match self {
            Self::Sqlite(c) => {
                let tx = match c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                {
                    Ok(tx) => tx,
                    Err(e) if e.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy) => {
                        return Ok(false)
                    }
                    Err(e) => return Err(e.into()),
                };
                ensure!(tx.execute(FIRST, [id])? == 1);
                match outcome {
                    Outcome::Commit => {
                        ensure!(tx.execute(SECOND, [id])? == 1);
                        tx.commit()?;
                    }
                    Outcome::Rollback => tx.rollback()?,
                    Outcome::RejectNow => {
                        ensure!(tx
                            .execute(INVALID, [])
                            .is_err_and(|e| sqlite_constraint(&e)));
                        tx.rollback()?;
                    }
                    Outcome::RejectAtCommit => {
                        tx.execute(DEFERRED, [])?;
                        ensure!(tx.commit().is_err_and(|e| sqlite_constraint(&e)));
                    }
                }
                Ok(true)
            }
            Self::Mvcc(c) => block_on(async {
                let tx = match c.transaction().await {
                    Ok(tx) => tx,
                    Err(e) if is_contention(&e) => return Ok(false),
                    Err(e) => return Err(e.into()),
                };
                ensure!(tx.execute(FIRST, [id]).await? == 1);
                match outcome {
                    Outcome::Commit => {
                        ensure!(tx.execute(SECOND, [id]).await? == 1);
                        tx.commit().await?;
                    }
                    Outcome::Rollback => tx.rollback().await?,
                    Outcome::RejectNow => {
                        ensure!(matches!(
                            tx.execute(INVALID, ()).await,
                            Err(turso::Error::Constraint(_))
                        ));
                        tx.rollback().await?;
                    }
                    Outcome::RejectAtCommit => {
                        tx.execute(DEFERRED, ()).await?;
                        ensure!(matches!(
                            tx.commit().await,
                            Err(turso::Error::Constraint(_))
                        ));
                    }
                }
                Ok(true)
            }),
        }
    }
}

#[derive(Default)]
struct Counts {
    commits: i64,
    rollbacks: i64,
    immediate: i64,
    deferred: i64,
    retries: i64,
    commit_progress: Progress,
}

// Include startup and the final delay. A late success must not hide a stall.
#[derive(Default)]
struct Progress {
    last: Duration,
    longest: Duration,
}

impl Progress {
    fn record(&mut self, elapsed: Duration) {
        self.longest = self.max_gap(elapsed);
        self.last = elapsed;
    }

    fn max_gap(&self, elapsed: Duration) -> Duration {
        self.longest.max(elapsed - self.last)
    }
}

struct Run {
    duration: Duration,
    pause: Duration,
    continuous: bool,
    stop: AtomicBool,
}

#[derive(Clone, Copy)]
struct Clock {
    start: Instant,
    wall: SystemTime,
}

impl Run {
    fn active(&self, clock: Clock) -> bool {
        !self.stop.load(Ordering::Relaxed)
            && (clock.start.elapsed() < self.duration
                || clock.wall.elapsed().is_ok_and(|wall| wall < self.duration))
    }

    fn watch<T>(&self, work: impl FnOnce() -> Result<T>) -> Result<T> {
        struct StopOnError<'a> {
            flag: &'a AtomicBool,
            success: bool,
        }
        impl Drop for StopOnError<'_> {
            fn drop(&mut self) {
                if !self.success {
                    self.flag.store(true, Ordering::Relaxed);
                }
            }
        }
        let mut stop = StopOnError {
            flag: &self.stop,
            success: false,
        };
        let result = work();
        stop.success = result.is_ok();
        result
    }

    fn writer(&self, store: &Store, profile: Profile, id: i64, clock: Clock) -> Result<Counts> {
        let mut client = store.connect()?;
        let mut totals = Counts::default();
        let mut step = 0_u64;
        let mut last = Instant::now();
        while self.active(clock) {
            let outcome = match step % 20 {
                1 => Outcome::Rollback,
                2 => Outcome::RejectNow,
                3 if profile.references() => Outcome::RejectAtCommit,
                _ => Outcome::Commit,
            };
            if !client.attempt(id, outcome)? {
                ensure!(
                    last.elapsed() < Duration::from_secs(30),
                    "starved writer {id}"
                );
                totals.retries += 1;
                thread::sleep(Duration::from_millis(1));
                continue;
            }
            last = Instant::now();
            match outcome {
                Outcome::Commit => {
                    totals.commits += 1;
                    totals.commit_progress.record(clock.start.elapsed());
                    ensure!(
                        !self.continuous
                            || totals.commit_progress.longest < Duration::from_secs(30),
                        "writer {id} stopped committing"
                    );
                }
                Outcome::Rollback => totals.rollbacks += 1,
                Outcome::RejectNow => totals.immediate += 1,
                Outcome::RejectAtCommit => totals.deferred += 1,
            }
            step += 1;
            thread::sleep(self.pause);
        }
        Ok(totals)
    }
}

fn exercise(profile: Profile, run: &Run) -> Result<Value> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("ledger.db");
    let store = Store::create(profile, &path)?;
    let mut previous = [0; WRITERS];
    let (mut reads, mut backups, mut busy) = (0_u64, 0_u64, 0_u64);
    let mut read_progress = Progress::default();
    let mut restore_progress = Progress::default();
    let mut max_clock_drift = Duration::ZERO;
    let clock = Clock {
        wall: SystemTime::now(),
        start: Instant::now(),
    };
    let writers = thread::scope(|scope| -> Result<Vec<Counts>> {
        let handles = (1..=WRITERS)
            .map(|id| {
                let store = &store;
                scope.spawn(move || {
                    run.watch(|| run.writer(store, profile, id as i64, clock))
                        .with_context(|| format!("writer {id}"))
                })
            })
            .collect::<Vec<_>>();
        let observer = run.watch(|| -> Result<()> {
            let client = store.connect()?;
            let mut next_report = 60;
            while run.active(clock) {
                client.audit(&mut previous)?;
                reads += 1;
                let elapsed = clock.start.elapsed();
                read_progress.record(elapsed);
                if backups == 0 || elapsed - restore_progress.last >= Duration::from_secs(2) {
                    if store.snapshot(&client, &mut previous)? {
                        backups += 1;
                        restore_progress.record(clock.start.elapsed());
                    } else {
                        busy += 1;
                    }
                }
                let elapsed = clock.start.elapsed();
                max_clock_drift = max_clock_drift.max(elapsed.abs_diff(clock.wall.elapsed()?));
                if run.continuous {
                    ensure!(
                        max_clock_drift < Duration::from_secs(5),
                        "wall and monotonic clocks diverged"
                    );
                    ensure!(
                        read_progress.max_gap(elapsed) < Duration::from_secs(30),
                        "interrupted observer reads"
                    );
                    ensure!(
                        restore_progress.max_gap(elapsed) < Duration::from_secs(30),
                        "interrupted live restores"
                    );
                }
                let elapsed = elapsed.as_secs();
                if elapsed >= next_report {
                    eprintln!(
                        "{} {elapsed}s  {reads} reads  {backups} restores  {previous:?}",
                        profile.name()
                    );
                    next_report = elapsed + 60;
                }
                thread::sleep(Duration::from_millis(10));
            }
            Ok(())
        });
        let writers = handles
            .into_iter()
            .map(|handle| handle.join().expect("writer panicked"))
            .collect::<Result<Vec<_>>>();
        observer?;
        writers
    })?;
    if run.stop.load(Ordering::Relaxed) {
        bail!("another participant failed");
    }
    let elapsed = clock.start.elapsed();
    let wall = clock.wall.elapsed()?;
    max_clock_drift = max_clock_drift.max(elapsed.abs_diff(wall));
    ensure!(
        reads > 0 && backups > 0,
        "no read or successful live backup"
    );
    for worker in &writers {
        ensure!(
            worker.commits > 0 && worker.rollbacks > 0 && worker.immediate > 0,
            "insufficient coverage, increase the duration"
        );
        ensure!((worker.deferred > 0) == profile.references());
    }
    let expected = writers.iter().map(|w| w.commits).collect::<Vec<_>>();
    drop(store);
    let audit = match profile {
        Profile::Sqlite => path,
        _ => {
            let db = block_on(Database::open_existing(path))?;
            Client::Mvcc(block_on(db.connect())?).audit(&mut previous)?;
            let export = dir.path().join("audit.sqlite");
            block_on(db.export_sqlite(&export))?;
            export
        }
    };
    let stock = open_existing(audit)?;
    ensure!(stock.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))? == "ok");
    ensure!(!stock.prepare("PRAGMA foreign_key_check")?.exists([])?);
    Client::Sqlite(stock).audit(&mut previous)?;
    ensure!(
        previous.as_slice() == expected,
        "durable counts {previous:?}, expected {expected:?}"
    );
    let sum = |f: fn(&Counts) -> i64| writers.iter().map(f).sum::<i64>();
    Ok(json!({
        "profile":profile.name(), "seconds":elapsed.as_secs_f64(), "writers":WRITERS, "reads":reads,
        "wall_seconds":wall.as_secs_f64(), "max_clock_drift_seconds":max_clock_drift.as_secs_f64(),
        "max_read_gap_seconds":read_progress.max_gap(elapsed).as_secs_f64(),
        "max_restore_gap_seconds":restore_progress.max_gap(elapsed).as_secs_f64(),
        "max_commit_gaps_seconds":writers.iter().map(|w|
            w.commit_progress.max_gap(elapsed).as_secs_f64()).collect::<Vec<_>>(),
        "validated_live_restores":backups, "busy_backups":busy,
        "commits":sum(|w| w.commits), "begin_retries":sum(|w| w.retries),
        "rollbacks":sum(|w| w.rollbacks), "immediate_rejections":sum(|w| w.immediate),
        "deferred_rejections":sum(|w| w.deferred), "reopened":previous, "integrity":"ok",
    }))
}

fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let duration = args
        .next()
        .context("usage: soak SECONDS [PAUSE_MS [--continuous]]")?;
    if duration == "--version" && args.len() == 0 {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    let seconds: u64 = duration.parse()?;
    let pause: u64 = args.next().unwrap_or_else(|| "20".into()).parse()?;
    let continuous = match args.next().as_deref() {
        Some("--continuous") => true,
        None => false,
        Some(other) => bail!("unknown option {other}"),
    };
    ensure!(seconds > 0 && pause <= 1000 && args.next().is_none());
    let run = Run {
        duration: Duration::from_secs(seconds),
        pause: Duration::from_millis(pause),
        continuous,
        stop: AtomicBool::new(false),
    };
    let profiles = thread::scope(|scope| {
        let handles = [
            Profile::Sqlite,
            Profile::Concurrent,
            Profile::Immediate,
            Profile::ForeignKeys,
        ]
        .map(|profile| {
            let run = &run;
            scope.spawn(move || {
                run.watch(|| exercise(profile, run))
                    .with_context(|| profile.name())
            })
        });
        let results = handles
            .into_iter()
            .map(|h| h.join().expect("profile panicked"))
            .collect::<Vec<_>>();
        // Report the original error even if a sibling noticed the stop flag first.
        let errors = results
            .iter()
            .filter_map(|r| r.as_ref().err())
            .map(|e| format!("{e:#}"))
            .collect::<Vec<_>>();
        ensure!(errors.is_empty(), "{}", errors.join("\n"));
        results.into_iter().collect::<Result<Vec<_>>>()
    })?;
    println!(
        "{}",
        json!({"version":env!("CARGO_PKG_VERSION"),"platform":std::env::consts::OS,
        "architecture":std::env::consts::ARCH,"requested_seconds":seconds,"pause_ms":pause,
        "continuous":continuous,
        "profiles":profiles})
    );
    Ok(())
}
