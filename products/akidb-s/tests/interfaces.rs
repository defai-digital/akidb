#![cfg(feature = "interfaces")]

use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Output, Stdio},
    time::Duration,
};

use akidb_s::rusqlite::Connection;
use serde_json::{json, Value as Json};
use tempfile::TempDir;
use tonic::{Code, Request};

#[allow(clippy::result_large_err)]
mod proto {
    tonic::include_proto!("akidb.snapshot.v1");
}
use proto::{
    snapshot_service_client::SnapshotServiceClient, sql_value::Value, ListQueriesRequest,
    QuerySnapshotRequest, SqlValue,
};

const TOKEN: &str = "local-interface-test-token-000000000000";
const TASKS: &str = "
    CREATE TABLE tasks(id INTEGER PRIMARY KEY, state TEXT, receipt BLOB);
    INSERT INTO tasks VALUES (9007199254740993, 'done', x'00A5');
    INSERT INTO tasks VALUES (9007199254740994, 'waiting', NULL);
";

struct Fixture {
    dir: TempDir,
    snapshot: PathBuf,
    policy: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let snapshot = dir.path().join("state.sqlite");
        let policy = dir.path().join("policy.json");
        let connection = Connection::open(&snapshot).unwrap();
        connection.execute_batch(TASKS).unwrap();
        drop(connection);
        let fixture = Self {
            dir,
            snapshot,
            policy,
        };
        fixture.configure(json!({
            "task": "SELECT id, state, receipt FROM tasks WHERE id = ?1",
            "too_many": "SELECT id FROM tasks ORDER BY id",
            "slow": "WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM seq WHERE x<1000000000) SELECT SUM(x) FROM seq"
        }));
        fixture
    }

    fn configure(&self, queries: Json) {
        fs::write(
            &self.policy,
            json!({
                "snapshot_id": "tasks-v1", "max_rows": 1, "max_bytes": 8192, "timeout_ms": 100,
                "queries": queries
            })
            .to_string(),
        )
        .unwrap();
    }

    fn command(&self, operation: &str) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_akidb-s"));
        command
            .arg(operation)
            .arg("--snapshot")
            .arg(&self.snapshot)
            .arg("--policy")
            .arg(&self.policy);
        command
    }

    fn query(&self, request: Json) -> Output {
        let mut child = self
            .command("query")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        writeln!(child.stdin.take().unwrap(), "{request}").unwrap();
        child.wait_with_output().unwrap()
    }
}

struct Process(Child);

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn request() -> Json {
    json!({"name":"task","params":[{"kind":"integer","value":"9007199254740993"}]})
}

fn json_line(reader: &mut impl BufRead) -> Json {
    let mut line = String::new();
    assert_ne!(reader.read_line(&mut line).unwrap(), 0);
    serde_json::from_str(&line).unwrap_or_else(|error| panic!("{error}: {line}"))
}

fn assert_ok(output: Output) -> Json {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

fn backup_command(operation: &str, engine: &str, backup: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_akidb-s"));
    command
        .arg(operation)
        .args(["--engine", engine, "--backup"])
        .arg(backup);
    command
}

#[test]
fn cli_verifies_and_restores_backups_and_enforces_query_policy() {
    let fixture = Fixture::new();
    assert_eq!(
        assert_ok(
            backup_command("verify-backup", "sqlite", &fixture.snapshot)
                .output()
                .unwrap()
        ),
        json!({"verified":true})
    );
    let restored = fixture.dir.path().join("restored.sqlite");
    assert_eq!(
        assert_ok(
            backup_command("restore", "sqlite", &fixture.snapshot)
                .arg("--output")
                .arg(&restored)
                .output()
                .unwrap()
        ),
        json!({"restored":true})
    );
    assert!(restored.is_file());
    assert!(!backup_command("restore", "sqlite", &fixture.snapshot)
        .arg("--output")
        .arg(&restored)
        .output()
        .unwrap()
        .status
        .success());
    let result = assert_ok(fixture.query(request()));
    assert_eq!(
        result["rows"][0],
        json!([
            {"kind":"integer","value":"9007199254740993"},
            {"kind":"text","value":"done"},
            {"kind":"blob","value":"AKU="}
        ])
    );
    for (input, error) in [
        (json!({"name":"too_many"}), "LIMIT_EXCEEDED"),
        (json!({"name":"missing"}), "UNKNOWN_QUERY"),
        (json!({"name":"task","sql":"SELECT 1"}), "INVALID_JSON"),
        (json!({"name":"slow"}), "TIMEOUT"),
    ] {
        let output = fixture.query(input);
        assert!(!output.status.success());
        assert!(String::from_utf8_lossy(&output.stderr).contains(error));
    }
    for sql in [
        "DELETE FROM tasks RETURNING id",
        "PRAGMA user_version",
        "SELECT 1; SELECT 2",
    ] {
        fixture.configure(json!({"blocked":sql}));
        let result = fixture.command("list-queries").output().unwrap();
        assert!(!result.status.success(), "{sql}");
    }
}

#[cfg(feature = "mvcc")]
#[tokio::test]
async fn mvcc_backup_restore_and_export_feed_the_snapshot_cli() {
    let mut fixture = Fixture::new();
    let expected = assert_ok(fixture.query(request()));
    let live = akidb_s::Database::open(fixture.dir.path().join("live.db"))
        .await
        .unwrap();
    live.connect()
        .await
        .unwrap()
        .execute_batch(TASKS)
        .await
        .unwrap();
    let backup = fixture.dir.path().join("offline.db");
    live.backup(&backup).await.unwrap();
    assert_eq!(
        assert_ok(
            backup_command("verify-backup", "mvcc", &backup)
                .output()
                .unwrap()
        ),
        json!({"verified":true})
    );
    let restored = fixture.dir.path().join("restored.db");
    assert_eq!(
        assert_ok(
            backup_command("restore", "mvcc", &backup)
                .arg("--output")
                .arg(&restored)
                .output()
                .unwrap()
        ),
        json!({"restored":true})
    );
    let restored = akidb_s::Database::open_existing(restored).await.unwrap();
    fixture.snapshot = fixture.dir.path().join("projected.sqlite");
    restored.export_sqlite(&fixture.snapshot).await.unwrap();
    assert_eq!(assert_ok(fixture.query(request())), expected);
}

#[test]
fn mcp_reads_the_same_pinned_snapshot_as_cli() {
    let fixture = Fixture::new();
    let expected = assert_ok(fixture.query(request()));
    let mut child = Process(
        fixture
            .command("mcp")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let mut input = child.0.stdin.take().unwrap();
    let mut output = BufReader::new(child.0.stdout.take().unwrap());
    let initialize = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
        "protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"test","version":"1"}
    }});
    writeln!(input, "{initialize}").unwrap();
    assert_eq!(
        json_line(&mut output)["result"]["serverInfo"]["name"],
        "akidb-s"
    );
    writeln!(
        input,
        "{}",
        json!({"jsonrpc":"2.0","method":"notifications/initialized"})
    )
    .unwrap();
    writeln!(
        input,
        "{}",
        json!({"jsonrpc":"2.0","id":2,"method":"tools/list"})
    )
    .unwrap();
    assert_eq!(
        json_line(&mut output)["result"]["tools"][1]["name"],
        "query_snapshot"
    );
    Connection::open(&fixture.snapshot)
        .unwrap()
        .execute("UPDATE tasks SET state='changed'", [])
        .unwrap();
    let call = json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{
        "name":"query_snapshot","arguments":request()
    }});
    writeln!(input, "{call}").unwrap();
    assert_eq!(
        json_line(&mut output)["result"]["structuredContent"],
        expected
    );
    drop(input);
    assert!(child.0.wait().unwrap().success());
}

#[tokio::test]
async fn grpc_authenticates_and_preserves_sql_types() {
    let fixture = Fixture::new();
    let mut child = Process(
        fixture
            .command("serve")
            .args(["--listen", "127.0.0.1:0"])
            .env("AKIDB_S_GRPC_TOKEN", TOKEN)
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let port = json_line(&mut BufReader::new(child.0.stderr.take().unwrap()))["port"]
        .as_u64()
        .unwrap();
    let mut client = SnapshotServiceClient::connect(format!("http://127.0.0.1:{port}"))
        .await
        .unwrap();
    assert_eq!(
        client
            .list_queries(ListQueriesRequest {})
            .await
            .unwrap_err()
            .code(),
        Code::Unauthenticated
    );
    let mut request = Request::new(QuerySnapshotRequest {
        name: "task".into(),
        params: vec![SqlValue {
            value: Some(Value::Integer(9007199254740993)),
        }],
    });
    request.set_timeout(Duration::from_secs(3));
    request
        .metadata_mut()
        .insert("authorization", format!("Bearer {TOKEN}").parse().unwrap());
    let result = client.query_snapshot(request).await.unwrap().into_inner();
    assert_eq!(result.snapshot_id, "tasks-v1");
    assert_eq!(
        result.rows[0].values[0].value,
        Some(Value::Integer(9007199254740993))
    );
    assert_eq!(
        result.rows[0].values[2].value,
        Some(Value::Blob(vec![0, 165]))
    );
}
