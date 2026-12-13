//! Kill a separate process after a witnessed transaction boundary or file growth.
use crate::{
    engine::{Connection, Database, Engine},
    identify, CREATE, INSERT, READ, UPDATE,
};
use anyhow::{anyhow, bail, ensure, Context, Result};
use futures_executor::block_on;
use serde_json::{json, Value};
use std::{
    env, fs,
    io::{self, BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

const COMMITS: i64 = 64;
const ROWS: i64 = COMMITS * 2;
// Repeat each row's id across the entire 16 KiB payload. A zero-filled
// page or swapped body will fail verification even if the length is right.
const PAYLOAD: &str = "CAST(replace(hex(zeroblob(1024)), '0', printf('%08x',id)) AS BLOB)";
const PENDING: &str = "COMMIT_ACKNOWLEDGED_AND_NEXT_WRITE_OPEN";

fn watched_file(engine: Engine, path: &Path, phase: &str) -> Result<Option<PathBuf>> {
    if phase == "pending" {
        return Ok(None);
    }
    let journal = match engine {
        Engine::Sqlite => path.with_extension("db-wal"),
        #[cfg(feature = "turso-preview")]
        Engine::Turso => path.with_extension("db-log"),
        _ => bail!("file growth probes require sqlite or turso"),
    };
    match phase {
        "commit" | "committed" => Ok(Some(journal)),
        "checkpoint" => Ok(Some(path.to_owned())),
        _ => bail!("expected pending, commit, committed or checkpoint"),
    }
}

pub fn run(name: &str, engine: Engine, phase: &str) -> Result<Value> {
    let directory = tempfile::tempdir()?;
    let path = directory.path().join("crash.db");
    let watched = watched_file(engine, &path, phase)?;
    let mut command = Command::new(env::current_exe()?);
    command
        // The killed child cannot drop Turso's temporary database. Place
        // it under the parent's fixture so normal cleanup removes it too.
        .env("TMPDIR", directory.path());
    #[cfg(windows)]
    command
        .env("TMP", directory.path())
        .env("TEMP", directory.path());
    let mut child = command
        .args([name, "crash-child"])
        .arg(&path)
        .arg(phase)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let output = child.stdout.take().context("missing child output pipe")?;
    let (send, receive) = mpsc::channel();
    let reader = thread::spawn(move || {
        for line in BufReader::new(output).lines().take(2) {
            if send.send(line).is_err() {
                break;
            }
        }
    });
    // Always terminate and reap the child, including on a failed witness.
    let mut completion = None;
    let observation = (|| -> Result<u64> {
        let line = receive.recv_timeout(Duration::from_secs(30))??;
        let Some(file) = watched.as_deref() else {
            ensure!(line == PENDING, "invalid witness {line}");
            return Ok(0);
        };
        let initial: u64 = line.parse()?;
        // Arm the observer before releasing the child. In the committed
        // phase wait for the explicit ack, without running a checkpoint.
        child
            .stdin
            .as_mut()
            .context("missing control pipe")?
            .write_all(b"G")?;
        if phase == "committed" {
            completion = Some(receive.recv_timeout(Duration::from_secs(30))??);
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let size = fs::metadata(file)?.len();
            if size > initial {
                return Ok(size - initial);
            }
            ensure!(Instant::now() < deadline, "no file growth during {phase}");
            thread::yield_now();
        }
    })();
    let killed = child.kill();
    let status = child.wait()?;
    reader
        .join()
        .map_err(|_| anyhow!("crash witness reader panicked"))?;
    let completion = completion.or(receive.try_recv().ok().transpose()?);
    let growth = observation.with_context(|| format!("missing {phase} witness ({status})"))?;
    killed.context("failed to terminate crash child")?;
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        ensure!(status.signal() == Some(9), "child was not killed: {status}");
    }
    #[cfg(not(unix))]
    ensure!(!status.success(), "child exited successfully");
    if let Some(line) = &completion {
        ensure!(line == "DONE", "unexpected completion witness {line}");
    }

    block_on(async {
        // A file can grow before or after the last record becomes durable.
        // Also test known-incomplete records on private copies before opening
        // the original, which may checkpoint and remove its journal.
        let prefixes = if phase == "committed" {
            let journal = watched.as_deref().context("missing journal")?;
            Some(verify_prefixes(engine, &path, journal, growth).await?)
        } else {
            None
        };
        let (identity, extra) = verify_recovery(engine, &path, phase != "pending").await?;
        let acknowledged = phase == "checkpoint" || completion.is_some();
        if phase != "commit" || acknowledged {
            ensure!(extra == acknowledged, "unexpected final transaction state");
        }
        Ok(json!({
            "identity": identity,
            "phase": phase,
            "observed_file_growth_bytes": growth,
            "operation_completion_witness": completion.is_some(),
            "verified_journal_prefix_bytes": prefixes,
            "acknowledged_commits_recovered": COMMITS + i64::from(acknowledged),
            "acknowledged_rows_recovered": ROWS * (1 + i64::from(acknowledged)),
            "extra_transaction_recovered": extra,
            "uncommitted_changes_visible": false,
            "post_recovery_write": "pass",
            "integrity": "ok",
        }))
    })
}

// Reconstruct the first byte, half, and all but the final byte of the last
// journal append. Each copy must retain exactly the previous 64 commits.
async fn verify_prefixes(
    engine: Engine,
    path: &Path,
    journal: &Path,
    growth: u64,
) -> Result<[u64; 3]> {
    let size = fs::metadata(journal)?.len();
    ensure!(growth >= 4 && growth <= size, "invalid journal growth");
    let prefixes = [1, growth / 2, growth - 1];
    for kept in prefixes {
        let copy = path.with_file_name(format!("prefix-{kept}.db"));
        fs::copy(path, &copy)?;
        // Rebuild SQLite's shared memory index from its WAL. The MVCC
        // fixture may also have a separate WAL alongside the logical log.
        let wal = path.with_extension("db-wal");
        if journal != wal && wal.try_exists()? {
            fs::copy(wal, copy.with_extension("db-wal"))?;
        }
        let target = watched_file(engine, &copy, "committed")?.context("missing journal path")?;
        let limit = size - growth + kept;
        let mut input = fs::File::open(journal)?.take(limit);
        ensure!(io::copy(&mut input, &mut fs::File::create_new(target)?)? == limit);
        let (_, extra) = verify_recovery(engine, &copy, true).await?;
        ensure!(
            !extra,
            "accepted incomplete append of {kept}/{growth} bytes"
        );
    }
    Ok(prefixes)
}

async fn verify_recovery(engine: Engine, path: &Path, has_payload: bool) -> Result<(Value, bool)> {
    let database = engine.open(path).await?;
    let connection = database.connect().await?;
    let integrity = connection.text("PRAGMA integrity_check").await?;
    ensure!(integrity == "ok", "integrity check: {integrity}");
    let extra = if has_payload {
        let count = connection
            .integer("SELECT count(*) FROM payload", &[])
            .await?;
        ensure!(count == ROWS || count == 0, "partial payload: {count} rows");
        let check = format!(
            "SELECT count(*) FROM payload WHERE id BETWEEN 1 AND ?1
            AND length(data)=16384 AND data={PAYLOAD}"
        );
        ensure!(
            connection.integer(&check, &[ROWS]).await? == count,
            "payload changed"
        );
        count == ROWS
    } else {
        false
    };
    verify_ledger(&connection, i64::from(extra)).await?;
    connection.execute(UPDATE, &[1]).await?;
    drop((connection, database));
    let database = engine.open(path).await?;
    let connection = database.connect().await?;
    ensure!(connection.integer(READ, &[1]).await? == 11 + i64::from(extra));
    Ok((identify(&connection, engine).await?, extra))
}

async fn verify_ledger(connection: &Connection, extra: i64) -> Result<()> {
    ensure!(
        connection
            .integer("SELECT count(*) FROM ledger", &[])
            .await?
            == ROWS
    );
    ensure!(
        connection
            .integer(
                "SELECT count(*) FROM ledger WHERE id BETWEEN 1 AND ?1 AND value = id * 10 + ?2",
                &[ROWS, extra],
            )
            .await?
            == ROWS,
        "partial or missing ledger updates"
    );
    Ok(())
}

pub async fn child(engine: Engine, path: &Path, phase: &str) -> Result<()> {
    ensure!(!path.try_exists()?, "crash fixture must be new");
    let watched = watched_file(engine, path, phase)?;
    let database = engine.open(path).await?;
    let connection = database.connect().await?;
    connection.verify_configuration(engine).await?;
    connection.execute(CREATE, &[]).await?;
    if watched.is_some() {
        if engine == Engine::Sqlite {
            connection
                .integer("PRAGMA wal_autocheckpoint=0", &[])
                .await?;
            connection.execute("PRAGMA cache_size=-8192", &[]).await?;
        } else {
            connection
                .execute("PRAGMA mvcc_checkpoint_threshold=-1", &[])
                .await?;
        }
        connection
            .execute(
                "CREATE TABLE payload(id INTEGER PRIMARY KEY, data BLOB)",
                &[],
            )
            .await?;
    }
    for counter in 1..=COMMITS {
        let last = 2 * counter;
        let first = last - 1;
        match &database {
            #[cfg(feature = "turso-preview")]
            Database::Turso(db) => {
                db.write_batch(
                    [(INSERT, (first, first * 10)), (INSERT, (last, last * 10))],
                    0,
                )
                .await?;
            }
            Database::Sqlite(..) => {
                connection.execute(engine.begin_write(), &[]).await?;
                connection.execute(INSERT, &[first, first * 10]).await?;
                connection.execute(INSERT, &[last, last * 10]).await?;
                connection.execute("COMMIT", &[]).await?;
            }
        }
    }
    connection.execute(engine.begin_write(), &[]).await?;
    if let Some(file) = watched {
        connection
            .execute("UPDATE ledger SET value=value+1", &[])
            .await?;
        connection
            .execute(
                &format!("INSERT INTO payload SELECT id, {PAYLOAD} FROM ledger"),
                &[],
            )
            .await?;
        if phase == "checkpoint" {
            connection.execute("COMMIT", &[]).await?;
        }
        println!("{}", fs::metadata(file)?.len());
        io::stdout().flush()?;
        let mut command = [0];
        io::stdin().read_exact(&mut command)?;
        ensure!(&command == b"G", "invalid control byte");
        if phase == "checkpoint" {
            ensure!(
                connection
                    .integer("PRAGMA wal_checkpoint(TRUNCATE)", &[])
                    .await?
                    == 0
            );
        } else {
            connection.execute("COMMIT", &[]).await?;
        }
        println!("DONE");
    } else {
        connection.execute(UPDATE, &[1]).await?;
        connection.execute(INSERT, &[ROWS + 1, -1]).await?;
        println!("{PENDING}");
    }
    io::stdout().flush()?;
    // EOF also terminates the child if the parent exits before sending a kill.
    io::stdin().read_exact(&mut [0_u8])?;
    bail!("unexpected input from crash harness")
}
