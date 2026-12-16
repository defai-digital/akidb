# AkiDB-A datasets, metrics and local queries

**1.0.0-rc.4, with 1.1 additions marked** · Use a registered model for facts that already have one
row per key. For histories that still contain corrections and retries,
use the [run catalog](akidb-a-runs.md) or resolve the complete history
in the host first. Both routes require an authorized, immutable snapshot.

## Try it locally

Run these commands from `products/akidb-a` with Node.js 24 or later.
Choose a new directory for each run. The [example](../../products/akidb-a/examples/orders.mjs)
creates a local DuckDB file, an operator policy and two JSON requests.

```sh
npm ci --ignore-scripts
node examples/orders.mjs orders-demo
node bin/akidb-a.mjs analyze --database orders-demo/sales.duckdb --policy orders-demo/policy.json < orders-demo/analyze.json
node bin/akidb-a.mjs profile --database orders-demo/sales.duckdb --policy orders-demo/policy.json < orders-demo/profile.json
```

These commands use shell input redirection. On Windows run them in
`cmd.exe`. In PowerShell pipe `Get-Content -Raw orders-demo/analyze.json`
to the command and omit `< orders-demo/analyze.json`. Use UTF-8 for input.

| Country | Grouping ID | Sales in USD | Paid orders |
| --- | ---: | ---: | ---: |
| JP | 0 | 60.00 | 1 |
| TW | 0 | 30.00 | 1 |
| NULL | 0 | 0.10 | 1 |
| NULL | 1 | 90.10 | 3 |

The policy excludes a void order and an order in a different workspace.
The first NULL represents a missing country. The second is the grand
total. The profile reports three observations, two distinct values and one
missing country. The totals only apply to this fixed sample.

The operator owns both file arguments. A policy file grants access to the
whole declared operation set for one workspace. Keep the files private,
pin the database and policy together, and restrict who can run the process.
The runner trusts both files and never derives identity from stdin. Do not
give an agent control of the command line, policy, database or environment.
Use an application host when permissions must be resolved for each caller.

When replacing the sample model, store the original dataset definition in
`policy.model`. The runner registers it when opening the policy. A serialized
registered object includes extra metadata and fails with `INVALID_POLICY`.
The policy budget requires `max_bytes`, `max_rows` and `timeout_ms`. The
request budget contains only `max_rows` and `timeout_ms`. Putting `max_bytes`
in a request returns `INVALID_REQUEST`.

## Register and authorize

The [TypeScript contract](../../products/akidb-a/catalog.d.mts) describes
the JSON input. `registerDataset` copies a trusted definition into an
immutable model. Inspect `model.metrics`, `model.dimensions`, `model.grain`
and `model.relationships` to explain a metric. Expose only the information
the caller may see. Use a new dataset version whenever a column, grain,
relationship, filter, unit or computation changes. Also advance the affected
metric, dimension and relationship versions. The host controls version
assignment and retains the registry. The SDK has no persistent schema registry.

This example uses the model and policy issued by the operator above.
`currentGrant` and `read` are application functions. The grant must pin the
entire snapshot and the same model object for the full duration of the read.

```js
import { analyze, profileDataset, registerDataset } from 'akidb-a';

const model = registerDataset(definition);
const host = {
  async authorize(plan, signal, operation) {
    const grant = await currentGrant(plan, operation, signal);
    if (!grant || grant.dataset !== model) return null;
    return {
      dataset: model, workspace_id: grant.workspace_id,
      metrics: grant.metrics, dimensions: grant.dimensions, profiles: grant.profiles,
      constraints: grant.constraints, budget: grant.budget,
      snapshot: grant.snapshot, read: grant.read.bind(grant),
    };
  },
};

const base = {
  dataset: 'orders', version: 1, mode: 'exact',
  period: { start: '2026-11-01', end_exclusive: '2026-12-01', timezone: 'UTC' },
  budget: { max_rows: 100, timeout_ms: 5000 },
};
const totals = await analyze(model, {
  ...base, metrics: ['sales', 'paid_orders'], group_by: ['country'], grouping: 'rollup',
}, host);
const distribution = await profileDataset(model, { ...base, field: 'country' }, host);
```

`authorize` receives the validated plan including filter values. Return
`null` on denial. The grant's `read(sql, bindings, signal)` executes the
single generated statement through the authorized owner. It returns the
complete array of row objects with BIGINT preserved as `bigint`. Interrupt
on abort and drain the connection before reuse. A response reveals dataset,
snapshot and definition versions, UTC observation time, reporting period,
field names, filter operators, results and diagnostics. It omits filter
values, workspace, row constraints, file paths and SQL. Choose public
snapshot IDs. Never use credentials as metadata.

## Define a model

- `dataset` identifies a relation in `main`. Names start with a lowercase
  ASCII letter and contain at most 63 lowercase letters, digits and
  underscores. Reserve `constructor`, `prototype`, `__proto__`, `grouping_id`
  and `workspace_id`. The last name is mandatory as a scope column.
- Declare up to 64 columns per relation. Each has an exact DuckDB `type`,
  `nullable` flag and optional `unit`. Supported types are `VARCHAR`,
  `BOOLEAN`, `INTEGER`, `BIGINT`, `DECIMAL(p,s)` with precision up to 38,
  `DATE` and UTC `TIMESTAMP`. Convert zoned timestamps in the host. Use
  finite dates in years 1 through 9999. Project short text keys for charts
  and profiles, up to 1,024 UTF-16 code units without NUL.
- Each scope is a non-null binary-compared `workspace_id VARCHAR`. The
  grain starts with this column and has one to seven other non-null columns.
  Every key must be a named column in the table or view. DuckDB's implicit
  `rowid` is a physical row number and cannot establish a unique business
  key. An explicit column named `rowid` works like any other declared key.
  Check uniqueness over all authorized facts before applying the requested
  period or filters. Each lookup target must have a unique, non-null key
  in the workspace. The host must pre-authorize all accessible lookup rows,
  for example through scoped views. `constraints` restrict fact rows only.
- A dimension selects one column directly or via a named relationship.
  Each relationship performs one workspace-scoped LEFT JOIN on equal types.
  Unmatched or missing fact keys produce NULL. A `one_to_one` relationship
  additionally requires unique non-null keys on the fact side. The planner
  joins only used relationships and rejects fan-out before returning rows.
  It never infers join paths from column names.
- Declare at most eight relationships, 32 dimensions and 64 metrics.
  Every metric includes a unit. Registered expressions are data, with no
  raw SQL, custom functions or file readers. A metric may include one fixed
  predicate on a fact column.

For example, add the following relationship and dimension to the host
definition when `orders.account_id` is a declared VARCHAR column. Supply
`main.accounts` in the same snapshot. Increase the model version before
registering the modified definition.

```js
const account = {
  table: 'accounts', version: 1, cardinality: 'many_to_one',
  key: 'account_id', target_key: 'id',
  columns: {
    workspace_id: { type: 'VARCHAR', nullable: false },
    id: { type: 'VARCHAR', nullable: false },
    region: { type: 'VARCHAR', nullable: true },
  },
};
const region = { column: 'region', relationship: 'account', version: 1 };
const regional = registerDataset({
  ...definition, version: 2, relationships: { account },
  dimensions: { ...definition.dimensions, region },
});
```

## Compute and interpret

| Aggregation | Inputs and NULL rules | JSON output |
| --- | --- | --- |
| `count` | All qualifying rows, no column | Integer string including zero |
| `count_distinct` | One column, ignore NULL | Integer string including zero |
| `sum`, `min`, `max` | One exact numeric column, ignore NULL | Integer or decimal string, NULL when empty |
| `avg` | Exact sum divided by non-null count | Eight fractional digits or NULL |
| `ratio_of_sums` | Divide the sums of `numerator` and `denominator`, ignoring NULL independently | Eight fractional digits, NULL when either sum is missing or the divisor is zero |

Version 1.1 adds [metrics built from other metrics](#build-metrics-from-other-metrics-11).

Compute subtotals from the underlying facts. Division uses exact signed
integers with a single round to nearest, ties to even. Read the unit, type
and scale in `schema`. The SDK does not convert currencies or infer
business rules. Use a fixed metric filter when both components of a ratio
must refer to the same eligible subset.

Choose one to twelve metrics. `group_by: []` requests a single total.
`grouping` defaults to `detail`. `rollup` adds prefix subtotals and the grand
total. `cube` adds all subsets. The low bit of `grouping_id` marks the last
dimension omitted from that grouping set. Up to six group keys are allowed,
or four for a cube. A date dimension may specify `bucket` as `day`, `week`
(Monday start), `month`, `quarter` or `year`. Periods on the model's
`time_field` use UTC calendar dates with an inclusive start and exclusive
end. Omitting the period includes rows with a missing timestamp.

An optional `top_k: { metric: 'sales', limit: 5 }` ranks detail groups by
one requested measure, descending with NULL last. Rank ratios before
rounding. Break ties by typed ascending group keys, strings in binary order,
NULL last. Return at most K rows even with ties. All groups must fit the
host's row cap, at most 10,000, before ranking. `groups_evaluated` reports
the candidate count. A top K cannot define a complete population.

`filters` is a conjunction of up to eight predicates on permitted
dimensions. A grant can add up to eight `constraints` on fact columns.
Use `{ dimension: 'country', op: 'eq', value: 'JP' }` or
`{ column: 'status', op: 'eq', value: 'paid' }` respectively. The available
comparisons are `eq`, `neq`, `lt`, `lte`, `gt` and `gte`. All literal values
are strings. Write exact decimal text with a leading digit and no exponent,
including for pure fractions. A `DECIMAL(4,4)` column accepts `"0.5"` and
returns `"0.5000"`. The text `".5000"` remains valid as a VARCHAR.
Use lowercase boolean
text and UTC timestamps with a trailing `Z` and up to six fractional digits.
Use `is_null` and `not_null` with no value. The host must allow each
requested metric, grouping key and filter dimension. A profile additionally
requires its field in `profiles`. It returns all value frequencies, missing
and distinct counts and the non-null range. Numeric and temporal quartiles
use discrete nearest rank. Empty and all-missing populations carry warnings.

## Build metrics from other metrics (1.1)

Four more aggregations cover filtered ratios, arithmetic, running totals and
earlier periods. They are data like the others, with no SQL text. Refer to
another metric by name and exact version. Registration fails when a
referenced version changes, so a new `sales` cannot silently alter a margin.

```js
const metrics = {
  orders: { version: 1, aggregation: 'count', unit: 'orders' },
  sales: { version: 1, aggregation: 'sum', column: 'amount', unit: 'USD' },
  paid_share: { version: 1, aggregation: 'ratio', unit: 'fraction',
    numerator: { aggregation: 'count', filter: { column: 'status', op: 'eq', value: 'paid' } },
    denominator: { aggregation: 'count' } },
  order_value: { version: 1, aggregation: 'derived', unit: 'USD/order', expression: {
    op: 'divide', left: { metric: 'sales', version: 1 }, right: { metric: 'orders', version: 1 } } },
  month_sales: { version: 1, aggregation: 'cumulative', unit: 'USD',
    base: { metric: 'sales', version: 1 }, window: { to_date: 'month' } },
  last_year: { version: 1, aggregation: 'prior_period', unit: 'USD',
    base: { metric: 'sales', version: 1 }, offset: { unit: 'year', count: 1 } },
};
```

| Aggregation | Meaning |
| --- | --- |
| `ratio` | Divide two `count` or `sum` parts. Each part has its own optional filter. |
| `derived` | `add`, `subtract`, `multiply` or `divide` other metrics. Added and subtracted metrics share one unit. |
| `cumulative` | Recompute the base over a window that ends with the current bucket: `to_date` a `month`, `quarter` or `year`, or `trailing` 2 to 366 buckets. |
| `prior_period` | The base `count` buckets or years earlier. |

The SDK reads exact totals, calculates with fractions and rounds once to
eight places. A `cumulative` or `prior_period` metric keeps the type of its
base. A missing operand or a zero divisor gives NULL. A window recomputes
the metric from its facts. A trailing distinct count therefore counts each
customer once, and a trailing ratio divides two totals.

A request for a `cumulative` or `prior_period` metric has three rules. Set a
`period` of whole buckets. Group by exactly one bucketed dimension on the
time field, plus any others. Use `detail` grouping. The answer has one row
for every bucket and every group seen in the facts it read, including empty
ones. Filters on the time field are refused, because they would hide the
earlier facts. Weeks cannot be combined with `to_date` or a year offset.
29 February has no counterpart in a common year and gives NULL, for counts too.

An earlier period can lie before the loaded data. Declare the loaded days in
the grant as `snapshot.coverage: { start, end_exclusive }`. A result that
needs other days carries `OUTSIDE_COVERAGE`. Without a declaration, or with a
row constraint on the time field, it carries `COVERAGE_UNKNOWN`.

A grant for a composite metric does not grant its inputs. The result names
the versions of the inputs the caller may see. If others contributed, the
warning `RESTRICTED_INPUTS` says so without naming them.

Metrics and dimensions accept a `description` of up to 1,024 UTF-16 code
units and up to eight `synonyms` of 64. Two metrics cannot share a synonym,
and neither can two dimensions. The text helps people and
[agents](akidb-a-mcp.md) choose a metric. It never changes a plan.

Declare [rollups](akidb-a-rollups.md) to answer repeated questions from
stored totals. To start from existing definitions,
[import them](akidb-a-import.md).

## Operate within limits

The local CLI reads a policy up to 256 KiB and one UTF-8 request up to
64 KiB. Each invocation creates a read-only owner with two threads,
128 MiB DuckDB memory, no disk spill, no external files and locked settings.
The database and its journal remain accessible to the engine. Apply process
and filesystem limits separately. The request budget covers planning,
authorization, queuing and reads. Allow additional time to start the process,
open the database and drain an interrupted statement. The response is
bounded by the grant's `max_bytes`, at most 32 MiB for the local runner.
A custom host must cap intermediate and transfer memory too.

On failure the CLI exits nonzero with one JSON error on stderr. The SDK
throws `AnalysisError`. Reject a stale `VERSION_MISMATCH` by obtaining the
current approved definition. Fix `INVALID_GRAIN` and `INVALID_RELATIONSHIP`
in the snapshot before retrying. `LIMIT_EXCEEDED` never yields a partial
table. Reauthorize after `ACCESS_DENIED`. Install the pinned peer for an
`ENGINE_UNAVAILABLE` CLI failure. See [runtime management](akidb-a-runtime.md)
for queueing, cancellation and optional result reuse and [qualification](../quality/akidb-a-rc.md)
for platform coverage and limitations.
