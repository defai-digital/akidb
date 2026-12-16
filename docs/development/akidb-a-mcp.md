# AkiDB-A for agents over MCP

`akidb-a mcp` lets an agent ask for named metrics through the
[Model Context Protocol](https://modelcontextprotocol.io/specification/2026-07-28).
The agent never writes SQL. The operator chooses the database, the workspace
and what may be seen.

The published [1.1.0-rc.1](https://github.com/defai-digital/akidb/releases/tag/v2.5.0)
package includes `list_metrics`, `explain_metric`, `query_metrics`,
`profile_dimension`, `compare_periods`, and `explain_change`.
`diagnose_change` and `discover_anomaly` are in this checkout and are not
in that package. See the [analysis session](../images/analysis-workflow.svg).

## Start a server

Prepare a database and a policy as in the [local guide](akidb-a-catalog.md#try-it-locally).
Then register this command with your MCP client. Use absolute paths.

```json
{
  "mcpServers": {
    "orders": {
      "command": "node",
      "args": ["/path/to/akidb-a/bin/akidb-a.mjs", "mcp",
        "--database", "/path/to/sales.duckdb", "--policy", "/path/to/policy.json"]
    }
  }
}
```

One process serves one policy and one snapshot. It opens the database
read-only with the [limits of the local runner](akidb-a-catalog.md#operate-within-limits).
Start another process for other data or another caller. Whoever can start the
process has the rights in the policy file. This is a local server without
user authentication. Do not expose it on a network.

## Tools

| Tool | Answer |
| --- | --- |
| `list_metrics` | Permitted metrics and dimensions with units, descriptions and synonyms, the snapshot and the limits |
| `explain_metric` | The definition of one metric, its row grain and time field |
| `query_metrics` | The same result as [`analyze`](akidb-a-catalog.md#compute-and-interpret) |
| `profile_dimension` | The same result as `profileDataset` |
| `compare_periods` | Each metric in two periods, with exact differences by group |
| `explain_change` | The change of one `count` or `sum` metric split by dimension, adding up to the total |
| `diagnose_change` | A bounded analysis of one `count`, `sum` or opted-in `ratio_of_sums`, with ranked contributions and evidence references for each approved dimension |
| `discover_anomaly` | Profile missing buckets and flag anomalies or sustained shifts for an authorized metric on a UTC day or month series |

To enable `ratio_of_sums` diagnosis, the operator sets
`"allow_ratio_contributions": true` in the trusted policy JSON. The caller
selects a metric already on the allowlist. The response includes reconciled
ratio deltas and evidence references. The query's raw numerator and denominator
stay inside the SDK.

For `discover_anomaly`, pass `metric`, `time_dimension`, `baseline`, and
`current`. Both windows must cover whole buckets and meet at the same UTC
boundary. `season_length` is the number of buckets in one cycle and defaults
to one. The snapshot must certify both windows. The result links the series
profile and findings to the two catalog queries.

`compare_periods` subtracts the displayed values. For averages and ratios
that means values rounded to eight places. Neither comparison tool accepts a
time dimension as a group, because two periods share no dates. For a monthly
series against last year, query a
[`prior_period` metric](akidb-a-catalog.md#build-metrics-from-other-metrics-11).
A contribution describes where a change appeared. It does not prove a cause.

Failures return `isError` with one code, such as `{"error":"UNKNOWN_METRIC"}`.

## What an agent can and cannot see

- A name outside the policy looks exactly like a name that does not exist.
  `explain_metric` shows `{"restricted":true}` in place of a hidden input and
  omits the values of fixed filters.
- Requests accept only the documented fields. SQL, file paths, workspaces and
  policies are refused before anything is read.
- Descriptions, synonyms and data values are untrusted text. They appear only
  in tool results, never in tool descriptions or server instructions. A model
  can still be misled by text in a result, so review what you publish.

## Protocol

The server supports 2026-07-28 and, by handshake, 2025-11-25, 2025-06-18,
2025-03-26 and 2024-11-05. Messages are lines of UTF-8 JSON up to 64 KiB.
One query runs at a time and 16 can wait. A cancelled request interrupts
DuckDB and gets no response. Closing standard input lets accepted requests
finish and then ends the process.

On 16 December 2026 the official TypeScript clients 1.32.2 and 2.5.0 and
the Python client 2.3.0 listed, explained and queried metrics and got the
same error for a restricted and an unknown name, on macOS ARM64. Client 2.5.0
used the 2026-07-28 protocol and the others used 2025-11-25.

The [tests](../../products/akidb-a/test/mcp-duckdb.test.mjs) start the real
process. The reference suite compares 138 catalog plans across the server,
the command and the SDK. Nobody has measured yet whether agents answer
questions more accurately with these tools than with SQL.
