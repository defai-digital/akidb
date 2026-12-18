# AkiDB command and service interfaces

| Product | Command | MCP over stdio | gRPC |
| --- | --- | --- | --- |
| AkiDB-R | `akidb` | `akidb mcp` for retrieval | `akidb server`, with the [retrieval contract](../../crates/proto/proto/akidb.proto) |
| AkiDB-A | `akidb-a` | `akidb-a mcp` for governed analytics | `akidb-a serve`, with [AnalyticsService](../../products/akidb-a/src/proto/analytics.proto) |
| AkiDB-S | `akidb-s` | `akidb-s mcp` for registered state reads | `akidb-s serve`, with [SnapshotService](../../products/akidb-s/proto/snapshot.proto) |

The AkiDB-A package includes gRPC. Build the AkiDB-S command, MCP and
gRPC adapters from the source archive with the `interfaces` feature. Use the [support matrix](../platform/SUPPORT.md)
for release packages and platform coverage.

## AkiDB-A

Prepare a DuckDB snapshot and policy using the
[local analytics tutorial](akidb-a-catalog.md#try-it-locally).
From a source checkout, run `npm ci --prefix products/akidb-a`.
An installed SDK needs the optional gRPC peers
`@grpc/grpc-js@1.14.7` and `@grpc/proto-loader@0.8.1`, plus
the DuckDB peer listed in [package.json](../../products/akidb-a/package.json).

Set `AKIDB_A_GRPC_TOKEN` to a secret of 32 to 256 printable ASCII
characters without spaces. Supply it in the `authorization` metadata
as `Bearer <token>`. Each process opens one read-only snapshot under
one policy. The listener defaults to `127.0.0.1:7412`; `--listen`
accepts IPv4 or IPv6 loopback.

```sh
node products/akidb-a/bin/akidb-a.mjs serve --database sales.duckdb --policy policy.json
```

Generate a client from the linked proto, or call the service with
`grpcurl` from the same host.

```sh
grpcurl -plaintext \
  -proto products/akidb-a/src/proto/analytics.proto \
  -H "authorization: Bearer $AKIDB_A_GRPC_TOKEN" \
  -d '{"metrics":["sales"]}' 127.0.0.1:7412 \
  akidb.analytics.v1.AnalyticsService/QueryMetrics
```

Start with `ListMetrics` for permitted names. Use `QueryMetrics` for
results or `ProfileDimension` for a permitted profile. The result
contains the SDK schema, source identity and evidence. Model-dependent
keys appear in a Protobuf Struct. Read exact numeric strings using the
associated SDK types. Pass gRPC deadlines and use the policy to bound
server work. See the [local MCP guide](akidb-a-mcp.md) for the stdio
configuration.

## AkiDB-S

Build the command with SQLite and the optional adapters for inspecting
SQLite snapshots and backups.

```sh
cd products/akidb-s
cargo build --locked --no-default-features --features bundled,interfaces --bin akidb-s
```

Add `mvcc` to the feature list to verify or restore native Turso backups.
The Rust embedded API and the Node binding build independently.

Create a standalone SQLite copy with the
[backup or export API](../../products/akidb-s/README.md#migration-and-recovery).
For a native MVCC backup, choose `--engine mvcc` for verification and
restore. For snapshot queries from MVCC data, use `export_sqlite`.
Restore publishes a fresh destination.

```sh
target/debug/akidb-s verify-backup --engine sqlite --backup state.sqlite
target/debug/akidb-s restore --engine sqlite --backup state.sqlite --output restored.sqlite
```

An operator supplies the snapshot and a JSON policy. Each query is a
single read-only statement with positional bindings. Only names and
bound values are caller input. A policy for an application that has a
`tasks` table could look like this.

```json
{
  "snapshot_id": "tasks-2026-12-17",
  "max_rows": 100,
  "max_bytes": 65536,
  "timeout_ms": 1000,
  "queries": {
    "task_status": "SELECT id, status FROM tasks WHERE id = ?1"
  }
}
```

```sh
target/debug/akidb-s list-queries --snapshot state.sqlite --policy reads.json
printf '%s\n' '{"name":"task_status","params":[{"kind":"integer","value":"7"}]}' |
  target/debug/akidb-s query --snapshot state.sqlite --policy reads.json
```

For MCP, launch `akidb-s mcp --snapshot state.sqlite --policy reads.json`
with absolute paths in your client's subprocess configuration. Use
`list_queries` and `query_snapshot`. CLI and MCP use tagged values.
Integers are decimal strings, blobs are base64 strings, real values
are JSON numbers, and null is `{"kind":"null"}`. The gRPC contract uses
signed 64-bit integers and bytes directly. All routes include the
snapshot ID, column names and rows.

For gRPC, set `AKIDB_S_GRPC_TOKEN` with the same token requirements as
AkiDB-A. The listener defaults to `127.0.0.1:7413`.

```sh
target/debug/akidb-s serve --snapshot state.sqlite --policy reads.json
grpcurl -plaintext -proto proto/snapshot.proto \
  -H "authorization: Bearer $AKIDB_S_GRPC_TOKEN" \
  -d '{"name":"task_status","params":[{"integer":"7"}]}' 127.0.0.1:7413 \
  akidb.snapshot.v1.SnapshotService/QuerySnapshot
```

The process validates and pins a private copy at startup. Restart with
a fresh policy and snapshot to advance the data. MCP and gRPC can reuse a
read-only connection and prepared statements for this copy. Each request
binds its own values and gets a new deadline. Builds that expose the
`sqlite_stmt` virtual table open a fresh connection for each request.

One query runs at a time. The query deadline includes waiting for a
worker. After a timeout or cancellation, SQLite may still be stopping
the previous read. A caller can retry a busy response within its own
deadline. If a row, byte or time limit is exceeded, the request fails
as a whole. The byte limit applies to the compact JSON result, including
column names, escaped text and base64-encoded BLOBs.

## Verification

The Embedded SQL workflow runs the snapshot interface tests on macOS
and Linux. The Windows workflow runs them for SQLite-only and MVCC
builds. The interface suite checks native MVCC backup and restore,
snapshot export, registered queries, MCP, and gRPC.

```sh
npm --prefix products/akidb-a run test:duckdb
npm --prefix products/akidb-a run test:pack
cargo test --manifest-path products/akidb-s/Cargo.toml --locked --all-features
cargo test --manifest-path products/akidb-s/Cargo.toml --locked \
  --no-default-features --features bundled,interfaces --test interfaces
```
