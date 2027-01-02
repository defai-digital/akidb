# AX DB-A

The current npm package is named `ax-db-a` and exposes the `ax-db-a` command
with an `akidb-a` compatibility alias. Use `akidb-a` as the import and command
name with the tarball from v2.6.3.

**Agentic Analytics Engine** · Node.js 26+ and TypeScript over DuckDB

On Mac, the current SDK and CLI require macOS 27 or later on Apple Silicon.

Ask for a named metric over an authorized snapshot, inspect the definition
and reproduce the result. Agents submit structured requests. The application
chooses the source, permission policy and resource limits.

![AX DB-A architecture. The host, the CLI, local MCP, or loopback gRPC asks the AX DB-A SDK for a named metric. The SDK sends read-only SQL to DuckDB, which is the engine. Agents do not write SQL. DuckDB does not open AX DB-S or AX DB-R. Diagnosis, seasonality, claims, and replay are in 1.1.0-rc.3.](../../docs/images/ax-db-a-architecture.svg)

| Version | API |
| --- | --- |
| AX DB v2.3.0 · AX DB-A 0.1.0 | [`compileCountRollup`](#usage) generates one query for detail counts, subtotals and totals over a trusted SELECT. |
| [AX DB v2.4.1](https://github.com/defai-digital/ax-db/releases/tag/v2.4.1) · **1.0.0-rc.4** | Standalone SDK and CLI with registered datasets, exact aggregation, statistical analysis, evidence checks and optional acceleration. [Qualification and open gates](https://github.com/defai-digital/ax-db/blob/v2.4.1/docs/quality/akidb-a-rc.md). |
| [AX DB v2.5.0](https://github.com/defai-digital/ax-db/releases/tag/v2.5.0) · **1.1.0-rc.1** | Composable metrics, reusable snapshot checks, optional rollups, MCP and model import. [Qualification and open gates](https://github.com/defai-digital/ax-db/blob/v2.5.0/docs/quality/akidb-a-1.1-rc.md). |
| [AX DB v2.6.1](https://github.com/defai-digital/ax-db/releases/tag/v2.6.1) · **1.1.0-rc.2** | Bounded analysis sessions, seasonal discovery, claim verification and replay, plus loopback gRPC. [Qualification](../../docs/quality/ax-db-a-1.1-rc.md). |
| [AX DB v2.6.2](https://github.com/defai-digital/ax-db/releases/tag/v2.6.2) · **1.1.0-rc.3** | Two-branch diagnosis with per-level evidence and replay, and stricter anomaly and request validation. [Qualification](../../docs/quality/ax-db-a-1.1-rc.md). |
| [AX DB v2.6.3](https://github.com/defai-digital/ax-db/releases/tag/v2.6.3) · **1.1.0-rc.4** | Bounded rollup commit and evidence verification, plus reliable MCP shutdown. [Qualification](../../docs/quality/ax-db-a-1.1-rc.md). |
| [AX DB v3.0.0](https://github.com/defai-digital/ax-db/releases/tag/v3.0.0) · **3.0.0** | Stable SDK and CLI with matching platform versions. [Qualification](../../docs/quality/ax-db-a-1.1-rc.md). |
| [AX DB v3.0.1](https://github.com/defai-digital/ax-db/releases/tag/v3.0.1) · **3.0.1** | Patch release with the same analytics API. |

The SDK keeps the original count API. The SDK accepts a host-supplied
executor. The CLI opens a local DuckDB snapshot read-only.

[Loopback gRPC](../../docs/development/product-interfaces.md#ax-db-a) exposes registered metrics over an authenticated loopback service.

## Try the stable release

Download the [starter ZIP](https://github.com/defai-digital/ax-db/releases/download/v3.0.1/ax-db-a-3.0.1-starter.zip)
and [checksum](https://github.com/defai-digital/ax-db/releases/download/v3.0.1/ax-db-a-3.0.1-starter.zip.sha256).
[Verify and extract](https://github.com/defai-digital/ax-db/blob/v3.0.1/docs/development/ax-db-a-charts.md#download-a-tested-starter)
the archive to a fresh directory. Use Node.js 26 or later and npm there.

```sh
npm ci --ignore-scripts --include=optional
npm test
```

The starter checks **USD 90.10 across three paid orders**. The first
install downloads the pinned DuckDB binding for your machine unless it
is already cached. No AX DB server is required.

From the repository root with Node.js 26 or later, run the
[local example](https://github.com/defai-digital/ax-db/blob/main/products/ax-db-a/examples/agent-runs.mjs)
against a disposable DuckDB file. No services or credentials are needed.

```sh
npm --prefix products/ax-db-a ci --ignore-scripts
npm --prefix products/ax-db-a run example
```

One model succeeds once in one run. Another succeeds once in nine runs.
The combined rate is **20%**. The SDK sums the counts before rounding.

```json
[
  {"model_id":"A","grouping_id":"0","success_rate":"1.00000000","run_count":"1"},
  {"model_id":"B","grouping_id":"0","success_rate":"0.11111111","run_count":"9"},
  {"model_id":null,"grouping_id":"1","success_rate":"0.20000000","run_count":"10"}
]
```

## Run a local analysis

From `products/ax-db-a` after installing the locked dependencies, use a new
directory for the example. The operator chooses both file paths. The request
on stdin cannot change the file, workspace or row policy.

```sh
node examples/orders.mjs orders-demo
node bin/ax-db-a.mjs analyze --database orders-demo/sales.duckdb --policy orders-demo/policy.json < orders-demo/analyze.json
node bin/ax-db-a.mjs profile --database orders-demo/sales.duckdb --policy orders-demo/policy.json < orders-demo/profile.json
```

Expect **USD 90.10 across three paid orders**, including one without a
country. The policy excludes a void order and another workspace. See the
[catalog and CLI guide](https://github.com/defai-digital/ax-db/blob/main/docs/development/ax-db-a-catalog.md)
for the query format, Windows commands, limits, errors and an application host.

When adapting the example, put the original dataset definition in
`policy.model`. The object returned by `registerDataset` is for in-process
SDK calls. A request budget contains only `max_rows` and `timeout_ms`.
Set `max_bytes` on the policy budget.

| Task | SDK entry points |
| --- | --- |
| Declare grain, types, metrics, joins and time buckets | `registerDataset` |
| Group, rank, roll up, build a cube or inspect a distribution | `analyze`, `profileDataset` |
| Resolve run histories before counting outcomes | `agentRuns`, `analyzeRuns`, `profileRuns` |
| Check current permissions and the bytes behind citations | `verifyRunEvidence` |
| [Compare periods, detect anomalies, reconcile changes, test associations and backtest forecast baselines](https://github.com/defai-digital/ax-db/blob/main/docs/development/ax-db-a-statistics.md) | `comparePeriods`, `detectAnomalies`, `explainChange`, `correlate`, `compareGroups`, `backtestForecast` |
| [Limit concurrency and opt into scoped reuse](https://github.com/defai-digital/ax-db/blob/main/docs/development/ax-db-a-runtime.md) | `createAnalyticsRuntime` |
| [Persist, refresh and rebuild a run chart or an additive registered metric](https://github.com/defai-digital/ax-db/blob/main/docs/development/ax-db-a-refresh.md) | `openRunMaterialization`, `openMetricMaterialization` |

Statistics operate on bounded, already authorized arrays. Preserve exact
amounts and counts as strings. Statistical estimates use floating point.
Check method, warnings and sample counts before interpreting an estimate.

## Run an analysis session

The SDK supports diagnosis, seasonal discovery, group comparison and data
quality sessions. The source examples below use a disposable database.

![Analysis session. The host authorizes one snapshot. A population gate can withhold findings when a calendar bucket is missing or undersized. diagnose_change reconciles an additive change, or a ratio of sums when the host allows it. discover_anomaly scores a UTC day or month series with seasonal MAD. series.trend is a bounded Theil–Sen slope. The claim graph cites the authorized queries. Replay reads the retained snapshot again.](../../docs/images/analysis-workflow.svg)

Run `npm run example:diagnosis` from `products/ax-db-a` with the locked
DuckDB peer installed. The example compares two sales periods on a disposable
database and prints independently reconciled contributions by region.
It also looks up one evidence record and replays the analysis against the
same open snapshot. Both checks run in the installed-package test.

`await startAnalysis(model, goal, host)` returns a handle with `getStatus()`,
`result` and `cancel()`. Check the session's `status` after awaiting
`handle.result`. Published sessions include `result.outcome` and warnings.
Validation and authorization can reject the call before a handle exists.

For `diagnose_change`, provide `allowed_dimensions` and a `baseline_period`
ending on or before `period.start`. The host certifies coverage of both
periods on one snapshot and authorizes every query. Counts and sums keep
their exact decimal-string deltas. By default each dimension independently
breaks down the same total. For a truncated ranking, add the entries in one
dimension and its matching `result.remainders` amount to recover the exact
total. The remainder carries the number of omitted groups and their combined
delta. Its evidence references the same four reads as the displayed groups.

Set `drill_down: true` to process `allowed_dimensions` in order. The planner
filters the next query pair to the displayed group with the strongest
unrounded contribution by absolute value. Nested claims and remainders carry
`parent_claim_id` and reconcile to that parent's signed `delta`. The session
follows its depth and query budgets and reauthorizes each grouped read,
including its ancestor filters.

The 1.1.0-rc.3 candidate also accepts `max_branches: 2` with
`drill_down: true`. This follows up to two nonzero displayed root groups
through the later dimensions, one leading child per branch, in level order.
The first-level groups and total are shared. Each deeper breakdown has its
own query evidence and reconciles to its own parent. Work stops at the first
uncompleted branch if a query limit or an unavailable dimension leaves the
analysis partial. An explicit `max_branches: 1` uses the default path.
The development checkout also accepts `dimension_order: 'adaptive'` on a
single path. At each level it reads every remaining authorized dimension and
follows the one whose leading group contributes most. The result carries
`ADAPTIVE_SELECTION`, because the path was chosen from the data.
[Drill-down semantics and stopping rules](https://github.com/defai-digital/ax-db/blob/main/docs/development/ax-db-a-statistics.md#follow-an-ordered-change-drill-down)

Set `allow_ratio_contributions: true` on the trusted host to diagnose a
registered `ratio_of_sums`. The planner reads exact numerators and denominators
through the authorized metric query and checks their grouped sums against the
period totals. It averages the two numerator/denominator update orders and
ranks by the exact contribution. Displayed contributions reconcile to the
eight-place total including the remainder. A nonpositive total denominator returns
insufficient data. A group with missing components, a negative denominator, or
a nonzero numerator at zero denominator makes that dimension unavailable.

The `discover_anomaly` goal on the same session API profiles and assesses a
registered metric by UTC day or month. Pass `time_dimension` and adjacent
baseline and assessment periods. The report counts missing buckets and
references the authorized queries behind each series assessment. When every
phase has at least five observations in each period, `series.trend` reports
a descriptive median slope per calendar bucket. Run
`npm run example:anomaly` for a local example of a sustained daily shift with
a missing bucket.
[Method and limits](https://github.com/defai-digital/ax-db/blob/main/docs/development/ax-db-a-statistics.md#profile-and-assess-an-authorized-series)

Use `npm run example:quality` to compare coverage, missing values, distinct
counts and exact distribution changes. The `profile_quality` goal requires
an unfiltered `count`, a UTC day or month `time_dimension`, adjacent periods
and up to five approved profile dimensions. It returns counts and exact
fractions without disclosing category labels. A verified quality report can
still warn of gaps or missing values. Inspect those warnings before treating
any change as a business finding.

Set the host's `population_gate` to an authorized unfiltered count,
UTC calendar dimension and minimum rows per bucket to require coverage
before diagnosis or anomaly detection. Missing or undersized buckets
return the population summary and an `insufficient_data` outcome.

Run `npm run example:comparison` to compare means across a family of
independent groups fixed by the host. Pass one `period` and the metric,
dimensions and ordered groups declared in `host.comparison_design`. A verified
`compare_groups` report contains all planned contrasts with simultaneous
intervals and adjusted p-values.
See [group comparisons](https://github.com/defai-digital/ax-db/blob/main/docs/development/ax-db-a-statistics.md#compare-predeclared-groups-on-a-snapshot).

The [local MCP session API](https://github.com/defai-digital/ax-db/blob/main/docs/development/ax-db-a-mcp.md#run-analyses-in-a-session)
accepts these goals via `start_analysis`. Use the returned `session_id` to
poll `get_analysis_status`, read `get_analysis_result` or cancel the run.
Pass `session_id` and `evidence_id` to `get_analysis_evidence`. When the
operator has enabled retention, call `replay_analysis` with the original
`session_id` and poll the new session. The local server retains terminal
sessions for up to five minutes and can evict them earlier.

Each published report includes a `claim_graph` linking findings to ordered
query evidence and a manifest with stable plan and result fingerprints.
Pass the original terminal session to `getAnalysisEvidence(model, session,
evidenceId, host)` for a fresh permission check and metadata lookup. The
lookup works without enabling replay. To enable
`replayAnalysis(model, session, host)`, the host must retain the immutable
snapshot, set `retain_for_replay: true` and include a complete `reuse` scope
in its grants. A replay receives a new handle, rereads the measured facts
and checks the result fingerprint before publication. To revisit a branch
that ran out of capacity, start a new analysis.
The SDK keeps its receipts in process memory. To keep a receipt across
processes, call `exportAnalysisReceipt(model, session, { key })` and store
the returned JSON record in a host-owned database. The key is a `Uint8Array`
or Buffer of at least 32 bytes, and the record carries an HMAC-SHA256 over
its fields. Call `importAnalysisReceipt(model, record, { key })` in another
process to rebuild the session and register its receipt for
`replayAnalysis` and `getAnalysisEvidence`. The host owns the store and the
key. Replay still reauthorizes and rereads the snapshot. A non-retained
session can be exported for evidence lookup, while replay still refuses it.
Saving only the JSON report does not preserve replay.
[Evidence and replay contract](https://github.com/defai-digital/ax-db/blob/main/docs/development/ax-db-a-statistics.md#trace-and-replay-a-published-analysis)

## New in 1.1.0-rc.1

| Task | Entry point |
| --- | --- |
| [Let an agent query named metrics over MCP](https://github.com/defai-digital/ax-db/blob/main/docs/development/ax-db-a-mcp.md) | `ax-db-a mcp` |
| [Define filtered ratios, arithmetic, running totals and prior periods](https://github.com/defai-digital/ax-db/blob/main/docs/development/ax-db-a-catalog.md#build-metrics-from-other-metrics-11) | `registerDataset` |
| [Validate a snapshot once](https://github.com/defai-digital/ax-db/blob/main/docs/development/ax-db-a-runtime.md#reuse-snapshot-checks-11) | `createAnalyticsRuntime` |
| [Answer from stored totals on larger tables, optional](https://github.com/defai-digital/ax-db/blob/main/docs/development/ax-db-a-rollups.md) | `buildRollup` |
| [Import dbt or Ossie definitions](https://github.com/defai-digital/ax-db/blob/main/docs/development/ax-db-a-import.md) | `akidb-a import`, `importSemanticModel` |

## Also in 1.1.0-rc.3

| Task | Entry point |
| --- | --- |
| [Choose rollups under a build and storage budget](https://github.com/defai-digital/ax-db/blob/main/docs/development/ax-db-a-rollups.md#choose-rollups-for-a-measured-workload) | `adviseRollups` |
| Check cited runs and document bytes with the chart | `analyzeRunsWithEvidence` |

## Counting agent runs

```js
import { agentRuns, analyzeRuns, profileRuns } from 'ax-db-a';

const input = {
  dataset: agentRuns.dataset,
  period: { start: '2026-11-01', end_exclusive: '2026-12-01', timezone: 'UTC' },
  mode: 'exact', budget: { timeout_ms: 5000, max_rows: 100 },
};
const chart = await analyzeRuns({
  ...input, metrics: ['success_rate', 'run_count'], group_by: ['model_id'], rollup: true,
}, host);
const days = await profileRuns({ ...input, field: 'day' }, host);
```

`host` is trusted application code. Its `authorize(plan, signal, operation)`
receives a frozen plan for `analyze` or `profile` and returns a grant or
`null`. The host checks the caller, period, source and policies on each call.
The grant supplies the workspace, metric and dimension allowlists,
an identified complete snapshot, budgets and a read-only executor.
See the [host contract](https://github.com/defai-digital/ax-db/blob/main/docs/development/ax-db-a-runs.md)
and [TypeScript declarations](https://github.com/defai-digital/ax-db/blob/main/products/ax-db-a/index.d.mts).

For each run the SDK checks for conflicting revisions, deduplicates repeats,
then selects its latest state within the cutoff. Only succeeded and failed
runs completed in the requested UTC period qualify. A retry within a run
counts once. Real NULL keys and rollups have different `grouping_id` values.
Counts are strings. The rate is an eight-place decimal string, or `null`
for an empty population. `profileRuns` returns the frequency table for one
permitted dimension, missing and distinct counts, and date quartiles for `day`.

`analyzeRunsWithEvidence({ request, evidence }, host)` is in 1.1.0-rc.3.
It verifies each cited run in the chart and checks document versions and
byte ranges. Two references to one run leave the denominator unchanged.
The host supplies both grants and the maximum observation gap. The SDK
returns the chart and citations together or rejects both.
Standalone `verifyRunEvidence(request, host)` accepts an optional
`timeout_ms` request field from 1 to 60,000 whole milliseconds (default
60,000). The deadline covers authorization and every reference resolution
and rejects with `TIMEOUT` when it expires. The combined chart call uses
its request budget for one shared deadline.
The [three-component example](https://github.com/defai-digital/ax-db/blob/main/docs/development/ax-db-a-runs.md#5-check-a-report-across-the-three-components)
shows host-managed snapshots and citation checks. See the [product requirements](https://github.com/defai-digital/ax-db/blob/main/docs/product/ax-db-a-prd.md)
and [architecture decision](https://github.com/defai-digital/ax-db/blob/main/docs/adr/0002-agentic-analytics.md)
for the remaining work.

## Stage an AX DB-S snapshot

`stageAkidbSSnapshot` reads only an offline AX DB-S SQLite backup or export:
a standalone rollback-journal file with no `-wal`, `-shm`, `-journal` or
`-log` sidecar. It never opens a live AX DB-S file. The adapter reads the
file through one descriptor into a private copy and checks that the
source did not change during the copy. The digest, SQLite and every row
then come from those bytes. The host registers the read-only marker and
table SELECTs, and the adapter binds `?1` to `workspace_id`. It stages
every table in one DuckDB transaction with bound values and returns a
snapshot descriptor for `grant.snapshot`.

```js
import { stageAkidbSSnapshot } from 'ax-db-a';

const staged = await stageAkidbSSnapshot({
  file: '/path/to/akidb-s-export.sqlite',
  connection, // host-owned DuckDB connection
  workspace_id: 'cedar',
  marker: {
    sql: `SELECT cutoff_revision, coverage_start, coverage_end_exclusive, observed_ms
          FROM report_marker WHERE workspace = ?1`,
  },
  tables: {
    agent_runs: {
      sql: `SELECT workspace_id, run_id, revision, agent_id, model_id, completed_at, outcome
            FROM runs WHERE workspace = ?1 ORDER BY run_id, revision`,
      columns: [
        { name: 'workspace_id', type: 'VARCHAR' },
        { name: 'run_id', type: 'VARCHAR' },
        { name: 'revision', type: 'BIGINT' },
        { name: 'agent_id', type: 'VARCHAR' },
        { name: 'model_id', type: 'VARCHAR' },
        { name: 'completed_at', type: 'TIMESTAMP' },
        { name: 'outcome', type: 'VARCHAR' },
      ],
    },
  },
});
```

The snapshot ID is `akidb-s/sha256:<hex>`, the SHA-256 digest of the bytes
the adapter copied and read. Pass `staged.snapshot` directly as `grant.snapshot`;
`staged.tables` gives each table's row count as a BigInt. Any failed check
throws `AnalysisError` and rolls back the DuckDB transaction.

Each registered statement must be a single `SELECT` or `WITH` query that
selects rows by `?1`. Binding alone filters nothing. The adapter ignores
string literals, quoted names and comments when it checks for a second
statement, a write keyword or `?1`. It refuses a query such as
`WITH … DELETE` before SQLite runs it. Values must already
have the declared type in SQLite:

- `BIGINT`: an integer.
- `BOOLEAN`: the integer `0` or `1`, or the text `'true'` or `'false'`.
- `DECIMAL(p, s)`: text or an integer that fits the precision and scale.
- `DATE`: `YYYY-MM-DD`.
- `TIMESTAMP`: a UTC date, optionally followed by a time.

The adapter rejects any other value instead of letting the cast convert
it. It reads at most 1,000,000 rows and 256 MiB by default; set
`limits.max_rows` and `limits.max_bytes` to change these limits. Errors:

| Code | Cause |
| --- | --- |
| `INVALID_REQUEST` | Options or registered SQL are invalid, or a staged table already exists. |
| `INVALID_SOURCE` | The file is live, linked or written while it is copied, fails its integrity or foreign key checks, or holds a value of the wrong type. |
| `INCOMPLETE_SOURCE` | The marker is missing, repeated or out of range. |
| `LIMIT_EXCEEDED` | The rows exceed a limit. |

## Installation

Download the [Node.js tarball](https://github.com/defai-digital/ax-db/releases/download/v3.0.1/ax-db-a-3.0.1.tgz)
and [checksum](https://github.com/defai-digital/ax-db/releases/download/v3.0.1/ax-db-a-3.0.1.tgz.sha256).
Verify the digest before installing. The [receipt](https://github.com/defai-digital/ax-db/releases/download/v3.0.1/ax-db-a-3.0.1.receipt.json)
identifies the commit and installed contents. The [CycloneDX inventory](https://github.com/defai-digital/ax-db/releases/download/v3.0.1/ax-db-a-3.0.1.development.cdx.json)
describes the development dependencies. The same tarball is in the starter.

```sh
npm install --ignore-scripts /path/to/ax-db-a-3.0.1.tgz
```

The SDK has no required npm runtime dependencies. For the local runner,
also install `npm install --save-exact --include=optional @duckdb/node-api@2.0.0-r.1`.
Run `npx --no-install ax-db-a --version` and check for `3.0.1`.
Use the CLI only with trusted operator files. When a command fails, the
first line of standard error is one JSON object such as
`{"error":"TIMEOUT"}` and the exit code is 1. Parse only that line. After an
unexpected internal error, reported as `EXECUTION_FAILED`, the following
lines hold the stack trace for the operator's log. The distribution channel is
GitHub Releases. The package stays private to npm.

### Build from source

Build and verify a portable package from the source checkout. Use a fresh
output directory. The check performs two packs, installs the archive offline
in an isolated client, checks its types and CLI, and writes a checksum,
verification receipt and development CycloneDX inventory.

```sh
cd products/ax-db-a
npm ci --ignore-scripts
npm run test:pack -- --output /path/to/fresh-output
```

### Upgrading from 1.0.0-rc.4

Keep the previous tarball and both npm manifests for rollback. Install
the new version in a fresh client and compare the same authorized snapshot.
The SDK retains the existing count and registered-metric APIs. The stored run
format is unchanged. Recreate the optional in-memory runtime when upgrading.
Use the same source, policy and permissions when comparing result rows.
- Declare a real column for every grain key. DuckDB's hidden `rowid`
  no longer stands in for a missing column. An explicit `rowid` still works.
- Rerun comparisons sensitive to large offsets or cancellation. Window
  totals, anomaly detection and Welch comparisons now retain small terms
  that earlier builds could lose.
- After rc.1, rerun any failed `DECIMAL(p,p)` analysis. Supply decimal
  literals as strings with a leading zero, such as `"0.5000"`.

## Usage

Use the original count compiler only from trusted application code.

```js
import { compileCountRollup } from 'ax-db-a';

const sql = compileCountRollup({
  sourceSql: 'SELECT region, channel FROM orders WHERE workspace_id = ?',
  dimensions: ['region', 'channel'],
  groupingSets: [['region', 'channel'], ['region'], []],
});
```

Pass the existing workspace binding to the DuckDB executor unchanged.
This function counts rows as supplied. For a count of runs the host must
prepare one row per run at the reporting cutoff.
`sourceSql` is a single trusted, already-authorized SELECT without a
statement terminator. The compiler accepts SQL from the host. Never pass
agent-supplied SQL through this API. Group keys reference declared projected columns.
Results contain the dimensions in input order, followed by
`grouping_id` and `row_count` as DuckDB BIGINT values. Result order is
unspecified.

## Testing

The unit suite requires only Node.js. For the direct DuckDB and TypeScript
checks, install the locked development dependencies in this checkout.
The package has no runtime dependencies.

```bash
cd products/ax-db-a
npm test
npm ci --ignore-scripts
npm run test:types
npm run test:duckdb
npm run test:reference
npm run test:pack
npm run check:upgrade
npm run check:soak -- --seconds 15
npm run bench
npm run bench:acceleration
npm run bench:dashboard -- --smoke
npm run check:scale
npm run bench:verified
npm run bench:preview -- --check-completion-limit
npm run bench:preview
node --test bench/verified-replay.test.mjs
npm run bench:handoff -- --help
npm run bench:rollup-workload -- --full
npm run bench:controls
npm run bench:calibration -- --full
npm run bench:seasonal -- --full
```

`test:reference` needs Python 3 (standard library only), the repository
docs and the local Git history of v2.5.0. It checks the published
definitions and examples, then compares
992 run plans, 96 run profiles, 120 catalog plans, 18 catalog profiles and
statistical estimates to independent calculations. It also reopens and
updates the same derived SQLite state in both SDK versions.
`check:upgrade` needs the Git history of v2.3.0 for the older count compiler.
The [soak guide](https://github.com/defai-digital/ax-db/blob/main/docs/development/ax-db-a-soak.md)
distinguishes a smoke check from the 4-hour qualification on each platform.

The short benchmark checks result parity. The [full baseline](https://github.com/defai-digital/ax-db/blob/main/docs/quality/ax-db-a-counts.md)
compares three individual queries with one combined count at three scales.

The [agentic analytics M0 guide](https://github.com/defai-digital/ax-db/blob/main/docs/quality/ax-db-a-agentic-m0.md)
records the pinned v2.5.0 baseline and the matched DuckDB rollup comparison.

In a source checkout, `bench:preview` checks 188 frozen sales tasks on the
SDK and local MCP. Use `--check-completion-limit` to check feasibility
without running SQL. A full preview run enforces completion and evidence
on both routes. The [M2 preview report](https://github.com/defai-digital/ax-db/blob/main/docs/quality/ax-db-a-verified-preview.md)
records 160/168 fully verified answers and 20/20 correct controls per
route in both the primary and confirmation runs. The replay test
checks retained sessions through the SDK and MCP stdio.

Keep the [original evaluation and noisy controls](https://github.com/defai-digital/ax-db/blob/main/docs/quality/ax-db-a-agentic-m2.md)
separate. `npm run bench:verified -- --require-completion` still fails on
the original missing-day cases. `npm run bench:controls -- --require-detection`
still fails on the noisy-series precision and recall targets. Without the
strict flags, the sales benchmark checks answers and evidence and the
meter benchmark checks result structure. Partial results never earn full
completion credit.

Use the [workflow handoff](https://github.com/defai-digital/ax-db/blob/main/docs/quality/ax-db-a-verified-handoff.md)
to export the same business goals with opaque task IDs. Score captured B2
and B3 responses offline, or compare their answers to a fresh local B4 run.
External trace hashes identify operator records. The scorer cannot verify
the underlying tool evidence from a hash.
