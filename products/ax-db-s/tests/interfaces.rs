#![cfg(feature = "interfaces")]

use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, ChildStdout, Command, Output, Stdio},
    time::{Duration, Instant},
};

use ax_db_s::rusqlite::Connection;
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

#[test]
fn both_sql_commands_report_the_same_package_version() {
    for (name, path) in [
        ("ax-db-s", env!("CARGO_BIN_EXE_ax-db-s")),
        ("akidb-s", env!("CARGO_BIN_EXE_akidb-s")),
    ] {
        let output = Command::new(path).arg("--version").output().unwrap();
        assert!(output.status.success());
        assert_eq!(
            String::from_utf8(output.stdout).unwrap().trim(),
            format!("{name} {}", env!("CARGO_PKG_VERSION"))
        );
    }
}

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
        self.configure_with_limits(queries, 1, 8192);
    }

    fn configure_with_limits(&self, queries: Json, max_rows: usize, max_bytes: usize) {
        fs::write(
            &self.policy,
            json!({
                "snapshot_id": "tasks-v1", "max_rows": max_rows, "max_bytes": max_bytes, "timeout_ms": 2000,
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
        "CREATE TEMP TABLE another(id INTEGER)",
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
    let live = ax_db_s::Database::open(fixture.dir.path().join("live.db"))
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
    let restored = ax_db_s::Database::open_existing(restored).await.unwrap();
    fixture.snapshot = fixture.dir.path().join("projected.sqlite");
    restored.export_sqlite(&fixture.snapshot).await.unwrap();
    assert_eq!(assert_ok(fixture.query(request())), expected);
}

fn start_mcp(fixture: &Fixture) -> (Process, ChildStdin, BufReader<ChildStdout>) {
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
    (child, input, output)
}

fn mcp_query(input: &mut impl Write, output: &mut impl BufRead, id: u64, query: Json) -> Json {
    let call = json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{
        "name":"query_snapshot","arguments":query
    }});
    writeln!(input, "{call}").unwrap();
    let response = json_line(output);
    assert_eq!(response["id"], id);
    response["result"]["structuredContent"].clone()
}

#[test]
fn mcp_reads_the_same_pinned_snapshot_as_cli() {
    let fixture = Fixture::new();
    let expected = assert_ok(fixture.query(request()));
    let (mut child, mut input, mut output) = start_mcp(&fixture);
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
    assert_eq!(mcp_query(&mut input, &mut output, 3, request()), expected);
    drop(input);
    assert!(child.0.wait().unwrap().success());
}

#[test]
fn mcp_snapshot_rebinds_parameters_and_recovers_after_errors() {
    let fixture = Fixture::new();
    fixture.configure(json!({
        "read": "SELECT ?1, changes(), total_changes(), last_insert_rowid(), hex(randomblob(16))",
        "slow": "WITH RECURSIVE seq(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM seq WHERE x<1000000000) SELECT SUM(x) FROM seq",
    }));
    let (mut child, mut input, mut output) = start_mcp(&fixture);
    let read = |value| json!({"name":"read", "params":[value]});
    let first = mcp_query(
        &mut input,
        &mut output,
        2,
        read(json!({"kind":"integer","value":"42"})),
    );
    let second = mcp_query(
        &mut input,
        &mut output,
        3,
        read(json!({"kind":"text","value":"new"})),
    );
    assert_eq!(first["rows"][0][0], json!({"kind":"integer","value":"42"}));
    assert_eq!(second["rows"][0][0], json!({"kind":"text","value":"new"}));
    assert_ne!(first["rows"][0][4], second["rows"][0][4]);
    assert_eq!(
        mcp_query(&mut input, &mut output, 4, json!({"name":"read"})),
        json!({"error":"INVALID_REQUEST"})
    );
    assert_eq!(
        mcp_query(&mut input, &mut output, 5, json!({"name":"slow"})),
        json!({"error":"TIMEOUT"})
    );
    // A timeout can reach the caller while SQLite is still stopping.
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut id = 6;
    let third = loop {
        let response = mcp_query(&mut input, &mut output, id, read(json!({"kind":"null"})));
        if response != json!({"error":"BUSY"}) {
            break response;
        }
        assert!(Instant::now() < deadline, "reader still busy after timeout");
        std::thread::sleep(Duration::from_millis(1));
        id += 1;
    };
    assert_eq!(third["rows"][0][0], json!({"kind":"null"}));
    for result in [first, second, third] {
        for column in 1..4 {
            assert_eq!(
                result["rows"][0][column],
                json!({"kind":"integer","value":"0"})
            );
        }
    }
    drop(input);
    assert!(child.0.wait().unwrap().success());
}

#[test]
fn mcp_snapshot_enforces_exact_json_bytes_with_escaping_and_blobs() {
    let fixture = Fixture::new();
    let limit = 1024;
    fixture.configure_with_limits(
        json!({
            "echo": "SELECT ?1 AS value, 1 AS marker UNION ALL SELECT NULL, 2",
            "blobs": "SELECT zeroblob(480), zeroblob(480)",
            "texts": "SELECT hex(zeroblob(300)), hex(zeroblob(300))",
            "page": "SELECT ?1 AS marker UNION ALL SELECT 2 UNION ALL SELECT 3 LIMIT ?2",
            "large": "SELECT zeroblob(?1)",
            "invalid_text": "SELECT zeroblob(480), zeroblob(480), CAST(x'ff' AS TEXT)"
        }),
        2,
        limit,
    );
    let escaped = "\"\\\n\u{0001}字".repeat(16);
    let mut expected = json!({"snapshot_id":"tasks-v1", "columns":["value", "marker"],
        "rows":[[{"kind":"text","value":escaped},{"kind":"integer","value":"1"}],
                 [{"kind":"null"},{"kind":"integer","value":"2"}]]});
    let padding = limit - serde_json::to_vec(&expected).unwrap().len();
    let value = format!("{escaped}{}", "x".repeat(padding));
    expected["rows"][0][0]["value"] = json!(value);
    assert_eq!(serde_json::to_vec(&expected).unwrap().len(), limit);
    let read = |text: &str| json!({"name":"echo", "params":[{"kind":"text","value":text}]});
    let (mut child, mut input, mut output) = start_mcp(&fixture);
    assert_eq!(
        mcp_query(&mut input, &mut output, 2, read(&value)),
        expected
    );
    for (id, query) in [
        (3, read(&format!("{value}x"))),
        (4, json!({"name":"blobs"})),
        (5, json!({"name":"texts"})),
    ] {
        assert_eq!(
            mcp_query(&mut input, &mut output, id, query),
            json!({"error":"LIMIT_EXCEEDED"})
        );
    }
    assert_eq!(
        mcp_query(&mut input, &mut output, 6, json!({"name":"invalid_text"})),
        json!({"error":"EXECUTION_FAILED"})
    );
    assert_eq!(
        mcp_query(&mut input, &mut output, 7, read(&value)),
        expected
    );
    let integer = |n: i64| json!({"kind":"integer", "value":n.to_string()});
    let page = |first, limit| json!({"name":"page","params":[integer(first),integer(limit)]});
    let blob = |size| json!({"name":"large","params":[integer(size)]});
    for (id, query) in [(8, page(11, 3)), (9, blob(1025))] {
        assert_eq!(
            mcp_query(&mut input, &mut output, id, query),
            json!({"error":"LIMIT_EXCEEDED"})
        );
    }
    let rows = mcp_query(&mut input, &mut output, 10, page(17, 1));
    assert_eq!(rows["rows"], json!([[integer(17)]]));
    let bytes = mcp_query(&mut input, &mut output, 11, blob(1));
    assert_eq!(bytes["rows"], json!([[{"kind":"blob","value":"AA=="}]]));
    drop(input);
    assert!(child.0.wait().unwrap().success());
}

#[test]
fn mcp_snapshot_keeps_statement_introspection_local_to_one_request() {
    // The sqlite_stmt virtual table is optional in system SQLite builds.
    if Connection::open_in_memory()
        .unwrap()
        .prepare("SELECT 1 FROM sqlite_stmt LIMIT 0")
        .is_err()
    {
        return;
    }
    let fixture = Fixture::new();
    let inspect = "SELECT sql, run FROM sqlite_stmt";
    fixture.configure(json!({"read": "SELECT 42", "inspect": inspect}));
    let (mut child, mut input, mut output) = start_mcp(&fixture);
    for id in [2, 4] {
        let read = mcp_query(&mut input, &mut output, id, json!({"name":"read"}));
        assert_eq!(read["rows"][0][0]["value"], "42");
        let result = mcp_query(&mut input, &mut output, id + 1, json!({"name":"inspect"}));
        assert_eq!(
            result["rows"],
            json!([[
                {"kind":"text","value":inspect}, {"kind":"integer","value":"1"}
            ]])
        );
    }
    drop(input);
    assert!(child.0.wait().unwrap().success());
}

#[test]
fn mcp_snapshot_executes_the_exact_registered_sql() {
    let fixture = Fixture::new();
    Connection::open(&fixture.snapshot)
        .unwrap()
        .execute_batch(
            "CREATE TABLE notes(id INTEGER); INSERT INTO notes VALUES(101);
             CREATE TABLE \"notes\u{a0}\"(id INTEGER); INSERT INTO \"notes\u{a0}\" VALUES(202);",
        )
        .unwrap();
    fixture.configure(json!({
        "ordinary": "SELECT id FROM notes",
        "identifier": "SELECT id FROM notes\u{a0}",
        "alias": "SELECT 1 AS name\u{a0}",
    }));
    let (mut child, mut input, mut output) = start_mcp(&fixture);
    for (id, name, expected) in [
        (2, "ordinary", "101"),
        (3, "identifier", "202"),
        (4, "identifier", "202"),
    ] {
        let result = mcp_query(&mut input, &mut output, id, json!({"name":name}));
        assert_eq!(
            result["rows"][0][0],
            json!({"kind":"integer","value":expected})
        );
    }
    let result = mcp_query(&mut input, &mut output, 5, json!({"name":"alias"}));
    assert_eq!(result["columns"][0], "name\u{a0}");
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
