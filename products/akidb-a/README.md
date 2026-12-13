# AkiDB-A

AkiDB-A adds single-node analytical capabilities over DuckDB for AX BI.
The first package compiles detail counts, subtotals, and totals into one
DuckDB statement using `GROUPING SETS`. `grouping_id` distinguishes missing
dimensions on subtotal rows from NULLs already present in the data.

AX BI can send the generated SQL through its existing managed DuckDB read
contract. The AX BI compiler supplies the authorized input query and bindings,
and the existing owner handles execution and Arrow encoding. This package is
a local integration candidate. AX BI chart routing still uses its existing
queries.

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
statement terminator. Group keys reference declared projected columns.
Results contain the dimensions in input order, followed by
`grouping_id` and `row_count` as DuckDB BIGINT values. Result order is
unspecified.

```bash
npm --prefix products/akidb-a test
```

## AX BI compatibility

Use a checkout whose `ax-services` dependencies and compiled output are
available. The compatibility test runs the actual owner and compares the
single query with separate grouping queries against a temporary fixture.
It checks Arrow integer width, workspace and integer bindings, real NULLs,
subtotals, and the empty-input total.

```bash
AX_BI_ROOT="$HOME/code/ax-bi" npm --prefix products/akidb-a run test:ax-bi
```
