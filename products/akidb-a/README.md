# AkiDB-A

**Agentic Analytics Engine** · Node.js and TypeScript over upstream DuckDB

| Version | API |
| --- | --- |
| AkiDB v2.3.0 · AkiDB-A 0.1.0 | [`compileCountRollup`](#usage) generates one query for detail counts, subtotals and totals over a trusted SELECT. |
| This checkout · 0.2.0-dev.1 | Adds `agentRuns`, `analyzeRuns` and `profileRuns` for versioned run metrics over an authorized snapshot. The API is under development. |

An application supplies the DuckDB executor and authorizes each read. The
first AX BI comparison uses a temporary chart fixture and its managed Arrow
read path. Production charts still use their existing queries.

## Try the development version

From the repository root with Node.js 24 or later, run the
[local example](https://github.com/defai-digital/akidb/blob/main/products/akidb-a/examples/agent-runs.mjs)
against a disposable DuckDB file. No services or credentials are needed.

```sh
npm --prefix products/akidb-a ci --ignore-scripts
npm --prefix products/akidb-a run example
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

## Counting agent runs

```js
import { agentRuns, analyzeRuns, profileRuns } from 'akidb-a';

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
See the [host contract](https://github.com/defai-digital/akidb/blob/main/docs/development/akidb-a-runs.md)
and [TypeScript declarations](https://github.com/defai-digital/akidb/blob/main/products/akidb-a/index.d.mts).

For each run the SDK checks for conflicting revisions, deduplicates repeats,
then selects its latest state within the cutoff. Only succeeded and failed
runs completed in the requested UTC period qualify. A retry within a run
counts once. Real NULL keys and rollups have different `grouping_id` values.
Counts are strings. The rate is an eight-place decimal string, or `null`
for an empty population. `profileRuns` returns the frequency table for one
permitted dimension, missing and distinct counts, and date quartiles for `day`.

Keep citations separate from facts. Two references to one run must leave
the denominator unchanged. There is no automatic AkiDB-S or AkiDB-R
connection. The [three-component example](https://github.com/defai-digital/akidb/blob/main/docs/development/akidb-a-runs.md#5-check-a-report-across-the-three-components)
shows host-managed snapshots and citation checks. See the [product requirements](https://github.com/defai-digital/akidb/blob/main/docs/product/akidb-a-prd.md)
and [architecture decision](https://github.com/defai-digital/akidb/blob/main/docs/adr/0002-agentic-analytics.md)
for the remaining work.

## Usage

Install the package into a Node application from this checkout:

```bash
npm install /path/to/akidb/products/akidb-a
```

```js
import { compileCountRollup } from 'akidb-a';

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
cd products/akidb-a
npm test
npm ci --ignore-scripts
npm run test:types
npm run test:duckdb
npm run test:reference
npm run bench
npm run check:scale
```

`test:reference` needs Python 3 (standard library only) and the repository
docs. It checks the published metric definition and examples, then compares
992 queries and 96 profiles with independent calculations over shuffled
run histories. Set `AX_BI_ROOT` to check both direct and managed reads.

The short benchmark checks result parity. The [full baseline](https://github.com/defai-digital/akidb/blob/main/docs/quality/akidb-a-counts.md)
compares three individual queries with one combined count at three scales,
both directly and through the AX BI chart owner.

## AX BI compatibility

Use a built AX BI checkout with `ax-services` dependencies installed. From
the AkiDB repository root, run the HTTP contract and chart-owner checks.
The synthetic shadow comparison uses separate reference queries with
independent arithmetic. It covers actual NULLs, cancellation, 64-bit
cutoffs, empty input and switching off the candidate read. Concurrent
charts check workspace isolation and the `OWNER_BUSY` response when
the owner declines a read. The SDK does not retry automatically.

```bash
AX_BI_ROOT="$HOME/code/ax-bi" npm --prefix products/akidb-a run test:ax-bi
AX_BI_ROOT="$HOME/code/ax-bi" npm --prefix products/akidb-a run test:reference
AX_BI_ROOT="$HOME/code/ax-bi" npm --prefix products/akidb-a run check:scale -- --full --ax-bi
```
