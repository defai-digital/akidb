mod engine;
mod workload;

use anyhow::{anyhow, bail, ensure, Context, Result};
use engine::{is_contention, Connection, Database, Engine};
use futures_executor::block_on;
use serde_json::{json, Value};
use std::{
    env,
    io::{self, BufRead, BufReader, Read, Write},
    path::Path,
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::Duration,
};

const CREATE: &str = "CREATE TABLE ledger (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)";
const INSERT: &str = "INSERT INTO ledger VALUES (?1, ?2)";
const UPDATE: &str = "UPDATE ledger SET value = value + 1 WHERE id = ?1";
const READ: &str = "SELECT value FROM ledger WHERE id = ?1";
const RECOVERY_COMMITS: i64 = 64;

fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let [engine, mode, rest @ ..] = args.as_slice() else {
        bail!("usage: qualification ENGINE probe|recover|benchmark [WRITERS] [TRANSACTIONS]");
    };
    let selected = Engine::parse(engine)?;
    let report = match (mode.as_str(), rest) {
        ("crash-child", [path]) => return block_on(crash_child(selected, Path::new(path))),
        ("probe", []) => block_on(probe(selected))?,
        ("recover", []) => recover(engine, selected)?,
        ("benchmark", []) => block_on(workload::benchmark(selected, 4, 200))?,
        ("benchmark", [writers, transactions]) => block_on(workload::benchmark(
            selected,
            writers.parse()?,
            transactions.parse()?,
        ))?,
        _ => bail!("invalid qualification arguments"),
    };
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}

async fn identify(connection: &Connection, engine: Engine) -> Result<Value> {
    connection.verify_configuration(engine).await?;
    let source_id = connection.text("SELECT sqlite_source_id()").await?;
    Ok(json!({
        "engine": format!("{engine:?}"),
        "sqlite_version": connection.text("SELECT sqlite_version()").await?,
        "source_id": source_id,
        "turso_header_version": connection.turso_version().await?,
        "synchronous": connection.integer("PRAGMA synchronous", &[]).await?,
        "busy_timeout_ms": connection.integer("PRAGMA busy_timeout", &[]).await?,
        "journal_mode": connection.text("PRAGMA journal_mode").await?,
        "platform": env::consts::OS,
        "architecture": env::consts::ARCH,
    }))
}

async fn probe(engine: Engine) -> Result<Value> {
    let directory = tempfile::tempdir()?;
    let path = directory.path().join("probe.db");
    let database = engine.open(&path).await?;
    let first = database.connect().await?;
    let second = database.connect().await?;
    let reader = database.connect().await?;
    let identity = identify(&first, engine).await?;
    second.verify_configuration(engine).await?;
    reader.verify_configuration(engine).await?;
    first.execute(CREATE, &[]).await?;
    first.execute(INSERT, &[1, 0]).await?;
    first.execute(INSERT, &[2, 0]).await?;

    // The two tiny rows begin in one SQLite table leaf page.
    let adjacent = overlap(engine, &first, &second, 2, false).await?;
    ensure!(first.integer(READ, &[1]).await? == 1);
    ensure!(first.integer(READ, &[2]).await? == i64::from(adjacent == "committed"));
    let same_key = overlap(engine, &first, &second, 1, false).await?;
    ensure!(
        same_key != "committed",
        "both writers committed the same key"
    );
    ensure!(first.integer(READ, &[1]).await? == 2);

    reader.execute("BEGIN", &[]).await?;
    ensure!(reader.integer(READ, &[1]).await? == 2);
    first.execute(engine.begin_write(), &[]).await?;
    first.execute(UPDATE, &[1]).await?;
    ensure!(reader.integer(READ, &[1]).await? == 2, "dirty read");
    first.execute("COMMIT", &[]).await?;
    ensure!(reader.integer(READ, &[1]).await? == 2, "snapshot changed");
    reader.execute("COMMIT", &[]).await?;
    ensure!(
        reader.integer(READ, &[1]).await? == 3,
        "fresh read is stale"
    );

    first.execute(engine.begin_write(), &[]).await?;
    first.execute(UPDATE, &[1]).await?;
    first.execute(UPDATE, &[2]).await?;
    first.execute("ROLLBACK", &[]).await?;
    ensure!(first.integer(READ, &[1]).await? == 3);
    ensure!(first.integer(READ, &[2]).await? == i64::from(adjacent == "committed"));
    let read_dependency = overlap(engine, &first, &second, 2, true).await?;
    let second_value =
        i64::from(adjacent == "committed") + i64::from(read_dependency == "committed");
    verify_rows(&first, [4, second_value]).await?;
    let mut live = [4, second_value];
    let backup_restore = if engine == Engine::Hctree {
        json!({"status": "unsupported", "detail": "HC-tree excludes the SQLite online backup API"})
    } else {
        let backup_path = directory.path().join("backup.db");
        database.backup(&backup_path).await?;
        first.execute(UPDATE, &[1]).await?;
        live[0] += 1;
        backup_report(engine, &backup_path, [4, second_value]).await?
    };
    verify_rows(&first, live).await?;
    drop((reader, second, first, database));
    Ok(json!({
        "identity": identity,
        "adjacent_keys": adjacent,
        "same_key": same_key,
        "disjoint_writes_after_reading_both_rows": read_dependency,
        "repeatable_read_and_no_dirty_reads": "pass",
        "rollback": "pass",
        "backup_restore": backup_restore,
        "stock_sqlite_tool": sqlite_tool(&path, live, false)?,
    }))
}

async fn verify_rows(connection: &Connection, values: [i64; 2]) -> Result<()> {
    ensure!(
        connection
            .integer("SELECT COUNT(*) FROM ledger", &[])
            .await?
            == 2
    );
    ensure!(connection.integer(READ, &[1]).await? == values[0]);
    ensure!(connection.integer(READ, &[2]).await? == values[1]);
    Ok(())
}

async fn backup_report(engine: Engine, path: &Path, values: [i64; 2]) -> Result<Value> {
    ensure!(path.is_file(), "backup produced no database");
    let stock_result = sqlite_tool(path, values, true)?;
    let restored = engine.open(path).await?;
    let connection = restored.connect().await?;
    verify_rows(&connection, values).await?;
    ensure!(connection.text("PRAGMA integrity_check").await? == "ok");
    let export: Option<Value> = match &restored {
        Database::Sqlite(..) => None,
        #[cfg(feature = "turso-preview")]
        Database::Turso(db) => {
            let sqlite = path.with_extension("sqlite");
            db.export_sqlite(&sqlite).await?;
            Some(sqlite_tool(&sqlite, values, true)?)
        }
    };
    connection.verify_configuration(engine).await?;
    drop((connection, restored));
    Ok(json!({
        "status": "pass",
        "stock_sqlite_tool": stock_result,
        "sqlite_export": export,
    }))
}

async fn overlap(
    engine: Engine,
    first: &Connection,
    second: &Connection,
    key: i64,
    shared_read: bool,
) -> Result<&'static str> {
    first.execute(engine.begin_write(), &[]).await?;
    let first_sum = if shared_read {
        Some(first.integer("SELECT SUM(value) FROM ledger", &[]).await?)
    } else {
        None
    };
    first.execute(UPDATE, &[1]).await?;
    let mut stage = "begin";
    let second_write = async {
        second.execute(engine.begin_write(), &[]).await?;
        if let Some(sum) = first_sum {
            ensure!(second.integer("SELECT SUM(value) FROM ledger", &[]).await? == sum);
        }
        stage = "write";
        second.execute(UPDATE, &[key]).await
    }
    .await;
    if let Err(error) = second_write {
        ensure!(is_contention(&error), "second writer at {stage}: {error:#}");
        second.rollback_if_active().await?;
        first.execute("COMMIT", &[]).await?;
        return Ok(stage);
    }
    first.execute("COMMIT", &[]).await?;
    match second.execute("COMMIT", &[]).await {
        Ok(()) => Ok("committed"),
        Err(error) if is_contention(&error) => {
            second.rollback_if_active().await?;
            Ok("commit")
        }
        Err(error) => Err(error.context("second writer at commit")),
    }
}

fn sqlite_tool(path: &Path, values: [i64; 2], read_only: bool) -> Result<Value> {
    let tool = env::var_os("AKIDB_S_SQLITE3").unwrap_or_else(|| "sqlite3".into());
    let mut command = Command::new(tool);
    if read_only {
        command.arg("-readonly");
    }
    let output = match command
        .args([
            "-batch",
            "-init",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        ])
        .arg(path)
        .arg("PRAGMA integrity_check; SELECT id, value FROM ledger ORDER BY id;")
        .output()
    {
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Ok(json!({"status": "tool_not_installed"}));
        }
        result => result?,
    };
    let matches = output.status.success()
        && String::from_utf8_lossy(&output.stdout).trim()
            == format!("ok\n1|{}\n2|{}", values[0], values[1]);
    Ok(json!({
        "read_only": read_only,
        "status": if matches { "pass" } else { "failed" },
        "stdout": String::from_utf8_lossy(&output.stdout).trim(),
        "stderr": String::from_utf8_lossy(&output.stderr).trim(),
    }))
}

fn recover(name: &str, engine: Engine) -> Result<Value> {
    let directory = tempfile::tempdir()?;
    let path = directory.path().join("crash.db");
    let mut child = Command::new(env::current_exe()?)
        .args([name, "crash-child"])
        .arg(&path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let output = child.stdout.take().context("missing child output pipe")?;
    let (send, receive) = mpsc::channel();
    let reader = thread::spawn(move || {
        let mut line = String::new();
        let result = BufReader::new(output).read_line(&mut line).map(|_| line);
        let _ = send.send(result);
    });
    let witness = receive.recv_timeout(Duration::from_secs(15));
    let killed = child.kill();
    let status = child.wait();
    reader
        .join()
        .map_err(|_| anyhow!("crash witness reader panicked"))?;
    ensure!(
        witness
            .context("timed out waiting for crash witness")??
            .trim()
            == "COMMIT_ACKNOWLEDGED_AND_NEXT_WRITE_OPEN",
        "crash child exited without an acknowledged commit witness ({status:?})"
    );
    killed.context("failed to terminate crash child")?;
    let status = status?;
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        ensure!(status.signal() == Some(9), "child was not killed: {status}");
    }
    #[cfg(not(unix))]
    ensure!(!status.success(), "child exited successfully");

    block_on(async {
        let database = engine.open(&path).await?;
        let connection = database.connect().await?;
        let integrity = connection.text("PRAGMA integrity_check").await?;
        ensure!(integrity == "ok", "integrity check: {integrity}");
        let rows = RECOVERY_COMMITS * 2;
        ensure!(
            connection
                .integer("SELECT COUNT(*) FROM ledger", &[])
                .await?
                == rows
        );
        ensure!(
            connection
                .integer(
                    "SELECT COUNT(*) FROM ledger WHERE id BETWEEN 1 AND ?1 AND value = id * 10",
                    &[rows],
                )
                .await?
                == rows
        );
        connection.execute(UPDATE, &[1]).await?;
        drop((connection, database));
        let database = engine.open(&path).await?;
        let connection = database.connect().await?;
        ensure!(connection.integer(READ, &[1]).await? == 11);
        Ok(json!({
            "identity": identify(&connection, engine).await?,
            "acknowledged_commits_recovered": RECOVERY_COMMITS,
            "acknowledged_rows_recovered": rows,
            "uncommitted_changes_visible": false,
            "post_recovery_write": "pass",
            "integrity": integrity,
        }))
    })
}

async fn crash_child(engine: Engine, path: &Path) -> Result<()> {
    ensure!(!path.try_exists()?, "crash fixture must be new");
    let database = engine.open(path).await?;
    let connection = database.connect().await?;
    connection.verify_configuration(engine).await?;
    connection.execute(CREATE, &[]).await?;
    for counter in 1..=RECOVERY_COMMITS {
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
    connection.execute(UPDATE, &[1]).await?;
    connection
        .execute(INSERT, &[RECOVERY_COMMITS * 2 + 1, -1])
        .await?;
    println!("COMMIT_ACKNOWLEDGED_AND_NEXT_WRITE_OPEN");
    io::stdout().flush()?;
    // EOF also terminates the child if the parent exits before sending a kill.
    io::stdin().read_exact(&mut [0_u8])?;
    bail!("unexpected input from crash harness")
}
