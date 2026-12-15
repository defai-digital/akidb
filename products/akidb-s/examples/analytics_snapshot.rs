//! Synthetic producer for the AkiDB-A platform example. Receive two verified
//! citation IDs on stdin and emit only the authorized snapshot as JSON.
use akidb_s::rusqlite::{params, Connection, OpenFlags};
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use std::{io::Read, path::Path};

const SCOPE: &str = "cedar";
const SCHEMA: &str = "
    CREATE TABLE runs(workspace TEXT, run_id TEXT, revision INTEGER, model TEXT, outcome TEXT,
                      agent TEXT DEFAULT 'ops', completed_at TEXT DEFAULT '2026-11-02 00:00:00');
    CREATE TABLE evidence(workspace TEXT, run_id TEXT, document_id TEXT, version TEXT,
                          chunk_id TEXT, digest TEXT, start_offset INTEGER, end_offset INTEGER);
    INSERT INTO runs(workspace,run_id,revision,model,outcome) VALUES ('other','1',1,'private','failed');
    INSERT INTO evidence VALUES ('other','1','private','private','private','private',0,1);";
const RETRY: &str = "INSERT INTO runs(workspace,run_id,revision,model,outcome)
                     VALUES ('cedar','2',2,'B','succeeded'), ('cedar','2',2,'B','succeeded')";
const AFTER: &str = "DELETE FROM runs WHERE workspace = 'cedar'";

fn record_runs(source: &mut Connection, citations: &[Value]) -> Result<()> {
    source.execute_batch(SCHEMA)?;
    let tx = source.transaction()?;
    for id in 1..=10 {
        let (model, outcome) = if id == 1 {
            ("A", "succeeded")
        } else {
            ("B", "failed")
        };
        tx.execute(
            "INSERT INTO runs(workspace,run_id,revision,model,outcome) VALUES (?1,?2,1,?3,?4)",
            params![SCOPE, id.to_string(), model, outcome],
        )?;
    }
    for item in citations {
        let field = |key: &str| item[key].as_str().context("missing citation identifier");
        tx.execute(
            "INSERT INTO evidence VALUES (?1,'1',?2,?3,?4,?5,?6,?7)",
            params![
                SCOPE,
                field("document_id")?,
                field("document_version")?,
                field("chunk_id")?,
                field("content_hash")?,
                item["start_offset"].as_i64().context("missing start")?,
                item["end_offset"].as_i64().context("missing end")?
            ],
        )?;
    }
    tx.commit()?;
    let rolled_back = source.transaction()?;
    rolled_back.execute(
        "INSERT INTO runs(workspace,run_id,revision,model,outcome)
                         VALUES ('cedar','11',1,'A','failed')",
        [],
    )?;
    rolled_back.rollback()?;
    Ok(())
}

fn read_snapshot(path: &Path, engine: &str) -> Result<Value> {
    akidb_s::verify_backup(path)?;
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let cutoff = db.query_row(
        "SELECT max(revision) FROM runs WHERE workspace=?1",
        [SCOPE],
        |row| row.get::<_, i64>(0),
    )?;
    let mut rows = db.prepare(
        "SELECT run_id, revision, model, outcome, agent, completed_at
         FROM runs WHERE workspace=?1 ORDER BY run_id, revision",
    )?;
    let runs = rows
        .query_map([SCOPE], |r| {
            Ok(json!({
                "run_id": r.get::<_, String>(0)?, "revision": r.get::<_, i64>(1)?.to_string(),
                "model_id": r.get::<_, String>(2)?, "outcome": r.get::<_, String>(3)?,
                "agent_id": r.get::<_, String>(4)?, "completed_at": r.get::<_, String>(5)?,
            }))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut evidence = db.prepare(
        "SELECT run_id, document_id, version, chunk_id, digest, start_offset, end_offset
         FROM evidence WHERE workspace=?1 ORDER BY start_offset",
    )?;
    let references = evidence
        .query_map([SCOPE], |r| {
            Ok(json!({
                "run_id": r.get::<_, String>(0)?, "document_id": r.get::<_, String>(1)?,
                "document_version": r.get::<_, String>(2)?, "chunk_id": r.get::<_, String>(3)?,
                "content_hash": r.get::<_, String>(4)?, "start_offset": r.get::<_, i64>(5)?,
                "end_offset": r.get::<_, i64>(6)?,
            }))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    ensure!(
        runs.len() == 12 && references.len() == 2,
        "incomplete snapshot"
    );
    Ok(
        json!({"engine": engine, "workspace_id": SCOPE, "cutoff_revision": cutoff.to_string(),
              "runs": runs, "references": references}),
    )
}

fn main() -> Result<()> {
    let input: Value = serde_json::from_reader(std::io::stdin().take(16384))?;
    let citations = input
        .as_array()
        .context("expected a JSON reference array")?;
    ensure!(citations.len() == 2, "expected two runbook references");
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("sqlite.db");
    let mut source = akidb_s::open(dir.path().join("runs.db"))?;
    record_runs(&mut source, citations)?;
    source.execute_batch(RETRY)?;
    akidb_s::backup(&source, &path)?;
    let sqlite = read_snapshot(&path, "sqlite")?;
    #[cfg(feature = "mvcc")]
    let mvcc = {
        // Import only on a private copy. Never open a live Turso file in SQLite.
        let target = dir.path().join("export.db");
        futures_executor::block_on(async {
            let db = akidb_s::Database::import_sqlite(&source, dir.path().join("turso.db")).await?;
            db.connect()
                .await?
                .execute(
                    "UPDATE runs SET revision=3 WHERE workspace='cedar' AND run_id='2' AND revision=2",
                    (),
                )
                .await?;
            db.export_sqlite(&target).await?;
            db.connect().await?.execute(AFTER, ()).await?;
            Ok::<_, anyhow::Error>(())
        })?;
        read_snapshot(&target, "turso")?
    };
    source.execute_batch(AFTER)?;
    ensure!(read_snapshot(&path, "sqlite")? == sqlite);
    let snapshots = [
        sqlite,
        #[cfg(feature = "mvcc")]
        mvcc,
    ];
    println!("{}", serde_json::to_string(&snapshots)?);
    Ok(())
}
