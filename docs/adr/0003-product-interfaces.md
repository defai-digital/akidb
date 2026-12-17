# 0003 Product command and service boundaries

## Decision

AkiDB is the suite name. Use AkiDB-R for retrieval, AkiDB-A for analytics,
and AkiDB-S for embedded transactional state. Use product binaries
`akidb-a` and `akidb-s`. The retrieval distribution uses the existing
`akidb` binary and `akidb.v1` API. A retrieval packaging rename can be
handled independently of the two new interfaces.

In the new commands, `mcp` means a subprocess speaking MCP over stdio,
whereas `serve` opens a gRPC listener. Use versioned Protobuf packages
named by domain. Initial contracts are
`akidb.analytics.v1.AnalyticsService` and
`akidb.snapshot.v1.SnapshotService`. Use domain verbs for MCP tools
and RPCs, such as `query_metrics` and `QueryMetrics`. Select the
database and policy at server launch. Both gRPC listeners bind to
loopback and require one operator-supplied bearer token for all calls.
Run a separate listener for each principal or policy. An authenticated
multi-tenant host or remote TLS gateway needs its own deployment design.

### Analytics

Expose metric discovery, queries, and dimension profiles. The gRPC and
MCP adapters share the same authorization, query planning, DuckDB owner,
and limits. Protobuf defines the inputs. Catalog entries and data
results can have model-dependent keys, so the response uses a
`google.protobuf.Struct`. The SDK's exact numeric results stay strings.
Keep the gRPC dependencies optional for SDK and stdio installations.

### Embedded state

The application owns and writes the live AkiDB-S file. The first
agent and RPC surfaces read a pinned SQLite snapshot from SQLite WAL
backup or from a Turso MVCC export. This keeps the live file within
its qualified process boundary. The operator registers named,
parameterized SELECT statements in a policy file. Clients submit
a name and positional typed values. SQLite enforces read-only
access and a statement authorizer. Enforce message, row, byte,
execution-time and concurrency limits. Preserve 64-bit integers and
blobs across transports.

The `akidb-s` operator commands also verify and restore native SQLite
and MVCC backups using the engine APIs. Restore publishes to a fresh
destination. Live remote writes, if needed, belong in a separate
host-owned service with application-defined commands and an explicit
transaction and retry contract.

## Implementation and acceptance

1. Add the analytics contract and local gRPC adapter. Verify discovery,
   queries, profiles, authorization, exact numeric results and packaging.
2. Add the optional native AkiDB-S command, snapshot policy, and shared
   CLI, MCP and gRPC query execution. Verify protocol parity, immutable
   snapshot behavior, backup handling and resource limits.
3. Document launch and verification commands. Exercise the actual
   command line and transport entry points with files created for tests.

## References

- [Protobuf style guide](https://protobuf.dev/programming-guides/style/)
- [gRPC deadlines](https://grpc.io/docs/guides/deadlines/)
- [MCP stdio transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
