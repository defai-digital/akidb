# AkiDB-A for agents over MCP

`akidb-a mcp` lets an agent ask for named metrics through the
[Model Context Protocol](https://modelcontextprotocol.io/specification/2026-07-28).
The agent never writes SQL. The operator chooses the database, the workspace
and what may be seen.

The [1.1.0-rc.2](https://github.com/defai-digital/akidb/releases/tag/v2.6.1)
package includes `list_metrics`, `explain_metric`, `query_metrics`,
`profile_dimension`, `compare_periods`, `explain_change`, `diagnose_change`,
`discover_anomaly`, and the asynchronous analysis tools below. See the [analysis session workflow](../images/analysis-workflow.svg).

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

The `akidb-a serve` command exposes named metrics over loopback gRPC
with one bearer token and the same policy. See the
[analytics interface](product-interfaces.md#akidb-a).

## Tools

| Tool | Answer |
| --- | --- |
| `list_metrics` | Permitted metrics and dimensions with units, descriptions and synonyms, the snapshot and the limits |
| `explain_metric` | The definition of one metric, its row grain and time field |
| `query_metrics` | The same result as [`analyze`](akidb-a-catalog.md#compute-and-interpret) |
| `profile_dimension` | The same result as `profileDataset` |
| `compare_periods` | Each metric in two periods, with exact differences by group |
| `explain_change` | The change of one `count` or `sum` metric split by dimension, adding up to the total |
| `diagnose_change` | A bounded analysis of one `count`, `sum` or opted-in `ratio_of_sums`, with ranked contributions and optional ordered drill-down |
| `discover_anomaly` | Profile missing buckets and flag anomalies or sustained shifts for an authorized metric on a UTC day or month series |
| `start_analysis` | Start a diagnosis, anomaly discovery, group comparison or data quality profile and get a local session identifier |
| `get_analysis_status` | Session state, used budget and a failure code when applicable |
| `get_analysis_result` | Completed or partial analysis, or the current session status |
| `cancel_analysis` | Request cancellation and return the current status |
| `get_analysis_evidence` | Published metadata for one evidence identifier within a local session |
| `replay_analysis` | Reauthorize a retained session and return a fresh session identifier |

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

## Run analyses in a session

Call `start_analysis` with the dataset returned by `list_metrics` and
the same goal fields used by the SDK. The following request diagnoses
a change in sales by region.

```json
{
  "goal": "diagnose_change",
  "dataset": "orders",
  "metric": "sales",
  "period": { "start": "2026-11-01", "end_exclusive": "2026-12-01" },
  "baseline_period": { "start": "2026-10-01", "end_exclusive": "2026-11-01" },
  "allowed_dimensions": ["region"]
}
```

Use the returned `session_id` with `get_analysis_status`,
`get_analysis_result`, and `cancel_analysis`. An active result request
returns the state and budget. A completed or partial result contains the
published analysis. Use its `evidence_id` with `session_id` in
`get_analysis_evidence` to fetch authorized query metadata. This rechecks
the published query's exact plan and filter path without issuing SQL.
For each `result.claim_graph` node, follow its JSON pointer from `result`
and look up each zero-based `evidence_indices` position in `result.evidence`.

To permit replay, an operator can set `"retain_for_replay": true` in the
trusted local policy while keeping the same immutable database open.
Clients cannot set it in an analysis goal. Call `replay_analysis` with
`{"session_id":"<original session ID>"}` and poll the returned identifier.
The server checks every original permission before starting, then reads
the facts again. It compares the aggregate inputs and the complete report
before publishing. A changed answer fails with `INVALID_RESULT`. A successful
replay has a new manifest with `replay_of` set to the prior identifier.
Replaying a partial result preserves its limits. To explore a branch
that could not be read earlier, call `start_analysis` again.
See [how the SDK verifies replay](akidb-a-statistics.md#trace-and-replay-a-published-analysis).

Both `start_analysis` with the `diagnose_change` goal and the one-shot
`diagnose_change` tool accept `drill_down: true`. By default each dimension
provides an independent breakdown of the overall change. With drill-down
enabled, list the authorized dimensions in the desired order. The planner
ranks groups by absolute unrounded contribution and filters the next pair
of reads to the leading group's key. Nested claims and remainders reference
their parent with `parent_claim_id`. Each level reports the signed local
total and local shares. Ratios keep the full-period weights across levels.

In the development checkout, add `"max_branches": 2` to either diagnosis
tool with `"drill_down": true` to follow up to two nonzero displayed
root groups. The planner visits each level in dimension order and follows
one nonzero displayed child per branch at later levels. The reported
contributions and any remainders use their respective parent's
`parent_claim_id` and ordered query evidence. The default is a single path,
which can also be requested with `"max_branches": 1`.

Use `budget.max_depth` and `budget.max_queries` to cap work. When a
dimension remains, an empty ranking or a zero leading contribution stops
the single path with `NO_DISPLAYED_CONTRIBUTION`. Tied ratio leaders favor a
visible amount. A nonzero single-path leader rounding to zero stops with
`LEADER_BELOW_DISPLAY_PRECISION`. A two-branch diagnosis can continue
through one branch when the other cannot descend and emits
`NO_DISPLAYED_CONTRIBUTION` when all paths stop with dimensions remaining.
`budget.top_k` limits the displayed groups for each parent, and caps
the number of displayed root groups available for branch selection.
A limit or unavailable breakdown stops the analysis with the completed
reconciliations and a partial outcome. Include each parent's matching
`result.remainders` delta to recover the exact displayed local total.
Every read stays within the policy's authorized dimensions, rows and snapshot.
[Drill-down method and result fields](akidb-a-statistics.md#follow-an-ordered-change-drill-down)

For `discover_anomaly`, supply `time_dimension` and optionally
`season_length` in place of `allowed_dimensions`. For `profile_quality`,
supply `time_dimension` for UTC days or months and an unfiltered `count`
metric. Each field in `allowed_dimensions` needs profile permission.
The quality run reports bucket coverage and populations for the two
adjacent periods, and exact distribution distances for permitted profiles.
All four goals accept an optional `budget`.

An operator can add `"anomaly_minimum_deviations": {"energy": 0.25}` to the
trusted local policy if that policy permits the registered `energy` metric.
Both the one-shot discovery tool and the session use the floor for that
metric. Clients cannot override it. See the
[noise-floor method and replay rules](akidb-a-statistics.md#profile-and-assess-an-authorized-series).

One analysis session may run at a time. The server retains at most 16
sessions with a combined 4 MiB budget for serialized results. A terminal
session expires five minutes after completion and can be evicted earlier
to make space. Keep any required result in the authorized client.
Expired or foreign identifiers return `UNKNOWN_SESSION` for lookups.
Replay returns `REPLAY_UNAVAILABLE` for expired, foreign, unfinished or
unretained sessions. A replay occupies the same single running slot as
a new analysis. Restarting the local server clears the registry.

An operator can require minimum calendar coverage for `diagnose_change`
and `discover_anomaly` by adding `"population_gate": {"metric": "orders",
"time_dimension": "day", "minimum_per_bucket": 5}` to the local policy.
An agent cannot supply or override this setting. Check `result.population`
and the warnings before interpreting a report. The [population check](akidb-a-statistics.md#require-a-minimum-population)
shares the session's query budget.

For `compare_groups`, the trusted policy must set a `comparison_design`
with the metric, group and unit dimensions, ordered groups, `design` set
to `independent`, a positive integer version and a `minimum_units` floor.
The client supplies one period and the matching family in `start_analysis`.

```json
{
  "goal": "compare_groups", "dataset": "sales", "metric": "orders",
  "group_dimension": "cohort", "unit_dimension": "participant",
  "groups": ["control", "pilot"],
  "period": {"start": "2026-01-01", "end_exclusive": "2026-02-01"}
}
```

The caller cannot provide raw samples, change the minimum or select just
the favorable contrasts. Inspect the outcome and warnings before using
`result.comparison`. See [sampling assumptions and limitations](akidb-a-statistics.md#compare-predeclared-groups-on-a-snapshot).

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
One query runs at a time and 16 can wait. A cancelled request gets
no response. Cancelling a pending start discards its session. Use
`cancel_analysis` after receiving a session identifier. Closing standard
input lets accepted tool requests settle, cancels background sessions
and ends the process.

On 16 December 2026 the official TypeScript clients 1.32.2 and 2.5.0 and
the Python client 2.3.0 listed, explained and queried metrics and got the
same error for a restricted and an unknown name, on macOS ARM64. Client 2.5.0
used the 2026-07-28 protocol and the others used 2025-11-25.

The [tests](../../products/akidb-a/test/mcp-duckdb.test.mjs) start the real
process. The reference suite compares 138 catalog plans across the server,
the command and the SDK. Nobody has measured yet whether agents answer
questions more accurately with these tools than with SQL.
