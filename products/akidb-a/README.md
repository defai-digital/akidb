# AkiDB-A

**Available in AkiDB v2.3.0** · AkiDB-A 0.1.0 for Node.js and TypeScript

AkiDB-A generates SQL for applications that run DuckDB on one host.
It compiles detail counts, subtotals and totals into one
DuckDB statement using `GROUPING SETS`. `grouping_id` distinguishes missing
dimensions on subtotal rows from NULLs already present in the data.

AX BI is the first integration target. It can send the SQL through its
managed DuckDB read contract. The AX BI compiler supplies the authorized input query and bindings,
and the existing owner handles execution and Arrow encoding. This package is
a local integration candidate. AX BI chart routing still uses its existing
queries.

**Planned direction** · An **Agentic Analytics Engine** over upstream DuckDB.
Start with versioned metrics, authorized snapshots and traceable answers.
The [product requirements](https://github.com/defai-digital/akidb/blob/main/docs/product/akidb-a-prd.md)
and [architecture decision](https://github.com/defai-digital/akidb/blob/main/docs/adr/0002-agentic-analytics.md)
describe future tools. The current package exports only `compileCountRollup`.

## Counting agent runs

For a report by outcome, supply an authorized view with one row per run
at a known cutoff. Filter by workspace, remove duplicate events and apply
revisions before grouping. A retry is another attempt within the same run.
Counting every attempt would inflate the run total.

The host owns the view and its freshness. Keep document citations separate
from facts used for counting. Joining two citations to one run can count it
twice. The package has no automatic
AkiDB-S or AkiDB-R connection. It counts rows. Calculating cost also
requires metered usage, prices and an attribution policy.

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
npm run bench
```

The short benchmark checks result parity. The [full baseline](https://github.com/defai-digital/akidb/blob/main/docs/quality/akidb-a-counts.md)
compares three individual queries with one combined count at three scales,
both directly and through the AX BI chart owner.

## AX BI compatibility

From the repository root, use an AX BI checkout whose `ax-services` dependencies and compiled output are
available. The compatibility test runs the actual owner and compares the
single query with separate grouping queries against a temporary fixture.
It checks Arrow integer width, workspace and integer bindings, real NULLs,
subtotals, and the empty-input total.

```bash
AX_BI_ROOT="$HOME/code/ax-bi" npm --prefix products/akidb-a run test:ax-bi
```
