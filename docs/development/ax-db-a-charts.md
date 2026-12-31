# AX DB-A chart example

Start with a chart the application already understands. This example
compares paid sales and order counts across countries. It runs locally
with the candidate SDK and the DuckDB peer. No BI server is required.

## Download a tested starter

Download the [AX DB-A 1.1.0-rc.4 ZIP](https://github.com/defai-digital/ax-db/releases/download/v2.6.3/akidb-a-1.1.0-rc.4-starter.zip)
and [SHA-256 checksum](https://github.com/defai-digital/ax-db/releases/download/v2.6.3/akidb-a-1.1.0-rc.4-starter.zip.sha256)
from AX DB v2.6.3 into the same directory. The ZIP includes the SDK,
example, lockfile, package receipt and development dependency inventory.
The native DuckDB package is selected during installation. Use the same
archive on macOS Apple Silicon, Ubuntu AMD64 and Windows x64.

On macOS or Linux, verify the archive before extracting it.

```sh
file=akidb-a-1.1.0-rc.4-starter.zip
shasum -a 256 -c "$file.sha256" && unzip "$file" -d akidb-a-starter
cd akidb-a-starter
```

In Windows PowerShell, use the following commands.

```powershell
$file = 'akidb-a-1.1.0-rc.4-starter.zip'
$expected = (Get-Content -LiteralPath "$file.sha256" -Raw).Split(' ')[0]
if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $expected) {
    throw 'AX DB-A checksum mismatch'
}
Expand-Archive -LiteralPath $file -DestinationPath akidb-a-starter
Set-Location -LiteralPath akidb-a-starter
```

Start with a new extraction directory. From the directory containing
`package.json`, use Node.js 24 or later and npm. The first install needs
the npm registry or a populated cache for the native DuckDB package.

```sh
npm ci --ignore-scripts --include=optional
npm test
```

Expect `USD 90.10 from 3 paid orders` and `"raw_query": "rejected"`.
The SDK tarball sits beside the lockfile. To use it in another project,
check its SHA-256 against `SHA256SUMS` and follow the
[installation instructions](../../products/ax-db-a/README.md#installation).
Keep the application on its previous version if a checksum, installation
or example check fails.

For a development build, [create the starter from a checkout](#try-it-as-an-installed-client).
Signed-in users can also download the per-runner starter artifacts from
a successful [CI run on main](https://github.com/defai-digital/ax-db/actions/workflows/ci.yml?query=branch%3Amain+event%3Apush).
These expire after 14 days and may contain newer code. The current SDK import
is `ax-db-a`. Use `akidb-a` instead for the v2.6.3 starter.

### Check an offline installation

The native binding for the target OS and CPU is an optional npm dependency.
An incomplete cache can leave a successful install with a CLI that returns
`ENGINE_UNAVAILABLE`. Always run `npm test` on the target machine. The
starter checks real DuckDB reads, totals and a rejected query.

For offline reinstallations, populate the cache on the target machine
using the commands above. Extract a second copy into an empty directory
outside any project with its own `node_modules`. Run the following commands.

```sh
npm ci --offline --ignore-scripts --include=optional
npm test
```

For missing dependencies, restore registry access and repeat the online
installation. If the binary is present but fails to load, check that its
platform and CPU match the running Node.js process. Once installed, the
example can run without the registry or the npm cache.

## Run it in the checkout

Use Node.js 24 or later. From the repository root, run

```sh
cd products/ax-db-a
npm ci --ignore-scripts
node examples/chart-demo.mjs
```

The [demo](../../products/ax-db-a/examples/chart-demo.mjs) creates an
isolated snapshot, registers an orders model and invokes the local runner.
The policy permits paid orders in one workspace. The second workspace and
a void order contribute nothing. The temporary files are removed on exit.

| Country | Sales, USD | Paid orders |
| --- | ---: | ---: |
| JP | 60.00 | 1 |
| TW | 30.00 | 1 |
| Missing country | 0.10 | 1 |
| All countries | 90.10 | 3 |

The missing country is a real NULL group. The demo requests the total in
a separate query over the same immutable snapshot. Keep integer and
decimal strings intact until the application formats them.

## Try it as an installed client

Use a new output directory. The [package check](../../products/ax-db-a/scripts/verify-package.mjs)
packs the SDK twice, compares all installed files with the checkout, checks
the public types, runs the CLI and tests an isolated starter. It also
writes the SDK tarball, a checksum file, a verification receipt and a
development dependency inventory.

```sh
npm run test:pack -- --output /path/to/new-output
cd /path/to/new-output/starter
npm ci --ignore-scripts --include=optional
npm test
```

Copy the **whole starter directory** to try it elsewhere. The SDK
dependency points to the adjacent tarball. The lockfile pins the native
DuckDB peer. The first installation needs access to the npm registry or a
cache containing the correct platform packages. The example runs offline
after installation. See the [starter instructions](../../products/ax-db-a/examples/README.md)
for commands that keep the generated fixture.

## Translate one approved query

The [planner](../../products/ax-db-a/examples/chart-query.mjs) is a
portable example supplied with the starter. A host application chooses
the registered model, policy, input snapshot and budget. It must validate
the whole chart context first, including the dataset, requested output,
time range and any transformations. Never extract a single query while
ignoring other requested work or required permissions.

```js
import { analyze } from 'ax-db-a';
import { planChart } from './chart-query.mjs';

export async function compareSales(model, authorizedHost) {
  const request = planChart(model, {
    columns: ['country'],
    metrics: ['sales', 'paid_orders'],
    orderby: [['country', true]],
  }, { max_rows: 100, timeout_ms: 5000 });
  if (request === null) return { supported: false };
  const result = await analyze(model, request, authorizedHost);
  return { supported: true, result };
}
```

The model must use the same metric definitions, grouping rules, units
and collation as the original application. Match the host to that
registration and bind its row policy independently of the chart input.
An accepted plan still goes through the [SDK checks](ax-db-a-catalog.md)
for typed values, grants, grain, joins, limits and snapshot completeness.

| Input | Accepted by this example |
| --- | --- |
| `columns` | Zero to six distinct registered dimension names. An empty list requests one total. |
| `metrics` | One to twelve distinct registered metric names. No inline expressions. |
| `filters` | Up to eight comparisons combined with AND. Each uses `col`, `op` and an exact string `val` for `==`, `!=`, `<`, `<=`, `>` or `>=`. Omit `val` for `IS NULL` and `IS NOT NULL`. |
| `orderby` | Absent, empty or the complete list of group columns ascending, in projection order. The SDK places NULLs last. |
| `row_limit` | An integer from 1 to 10,000. The tighter host or chart bound applies. An excess group count raises `LIMIT_EXCEEDED`. Partial rows are never returned. |

The example declines raw projections, additional query fields, custom SQL,
sets of filter values, partial ordering, metric ordering, pagination and
post-processing. An application requiring truncation or a default ordering
must implement and test those semantics separately. Keep a floating-point
measure on its existing path when the registered metric requires exact
decimals. A cast can change totals or ranking.

## Integration boundary

AX DB-A does not install itself into another application's chart route.
The [mapped-query tests](../../products/ax-db-a/test/catalog-duckdb.test.mjs)
exercise the direct DuckDB path and do not check displayed SQL.
The [warehouse request test](#qualify-one-ax-bi-kpi) covers one chart
through the AX BI worker. Rails authorization, browser rendering, the
desktop CSV path and other application templates need their own checks.

A safe rollout starts with the existing authorized route serving the
response. Compare candidate rows against the same source revision and
scope. Record empty results separately. Review mismatches in types, NULL
order, time zones and totals before enabling any selected template.
If the planner returns `null`, keep the original authorized route. Treat
access denial, cancellation, an invalid snapshot or an exceeded limit as
an error. Do not strip filters, increase limits or switch identities to
obtain a result.

## Exercise a shadow comparison

The [checkout example](../../products/ax-db-a/examples/chart-shadow.mjs)
leaves the live result on the host's existing authorized reader. It starts
disabled and samples zero requests by default. Supply an independent
read-only candidate owner on an identical committed snapshot, a small
budget and a sampling rate in basis points. The host must check the
caller, template, row policy and displayed query before either read.
Keep exact values available before formatting.

```js
const shadow = createChartShadow({
  model, candidateHost, budget: { max_rows: 1000, timeout_ms: 5000 },
  sample_rate_bps: 100,
});
shadow.setEnabled(true);
const rows = await shadow.run({
  query, sample_bucket, scope, signal, readBaseline,
  baseline_schema: [{ name: 'region', type: 'VARCHAR' }, { name: 'orders', type: 'BIGINT' }],
});
```

Assign a stable bucket from 0 through 9,999 in the host. At 100 basis
points only buckets below 100 participate. Supply the authorized
`workspace_id`, complete `snapshot` and any row `constraints` in `scope`.
Capture the actual baseline schema in projection order, including
`scale` for an SDK fixed-scale `DECIMAL`. The helper checks names and
types even for empty results. It accepts exact strings, booleans, safe
integers, bigints and nulls in plain row objects.

The baseline callback receives the caller's signal. Its return value or
error passes through unchanged. A sampled request copies bounded rows
before returning and schedules the comparison on the next event-loop
turn. Workspace, snapshot ID, observation time, coverage and row
constraints must agree before the candidate can read. Only one candidate
can run at once. Busy, unsupported and denied requests never trigger a
retry or a route change. `shadow.status()` reports aggregate counts and
fixed skip reasons. No raw values, identifiers, SQL or exceptions are
included in those counters.

```js
shadow.setEnabled(false);
await shadow.drain();
```

Disable before closing the candidate owner. This cancels active work and
prevents pending baselines from scheduling a new comparison. Draining
waits for the candidate owner's authorization and native reads to settle.
Both operations should honor their abort signal so the owner can shut down
promptly. Run `node --test test/chart-shadow.test.mjs`
for the lifecycle and parity tests. The compiled local integration also
exercises two isolated owners using copies of the same committed fixture.
It served six baseline requests and matched two sampled results, including
one empty result.

### Qualify one AX BI KPI

Run the checkout tests with Node.js 24.16 or later in the 24.x line,
a built AX BI `ax-services` checkout and the native AX BI SQL guard from
that release. Supply the guard digest from the build or deployment
receipt.

```sh
cd products/ax-db-a
AX_BI_ROOT=/path/to/built/ax-bi \
  AXBI_WAREHOUSE_WORKER_SQL_GUARD=/path/to/ax-sql-guard \
  AXBI_WAREHOUSE_WORKER_SQL_GUARD_SHA256="$guard_sha256" \
  npm run test:ax-bi
```

The [warehouse request test](../../products/ax-db-a/test/ax-bi-charts.test.mjs)
uses Fastify's HTTP injection to send a sealed `chart_data` request through
the real warehouse operation and native SQL guard. The query includes the
neutral defaults added by Rails to a saved count chart. The adapter accepts
only a zero offset, disabled row count, full results, empty extras and
`No filter` for the time range when Rails supplies those fields.
The fixture has rows from two workspaces. The candidate uses an independent
owner on a copy of the committed fixture. Check that the scoped count is
two and the empty input returns zero. The unauthorized request never
reaches the operation. The granted shadow matches, a denied candidate
performs no read and switching off shadow preserves the original response
bytes. The HTTP test is skipped if neither guard setting is supplied.

A separate local Rails rehearsal signed in two fixture users and requested
the same saved chart through `GET /api/v1/chart/:id/data/`. The permitted
user's row policy reached the real worker and the result was two with
shadow disabled, enabled and disabled again. The enabled comparison
matched with one candidate read. The hidden chart returned 404 to the
second user before a worker request. The rehearsal used a disposable
metadata database and DuckDB snapshot.

For an AX BI trial, record the deployment revision, one compatible saved
KPI and the versioned definition of its count. Keep Rails responsible for
caller identity, chart permissions and row policy. Map only the approved
query to the SDK, and pin the baseline and candidate to the same source
revision and effective row constraints. Keep the original HTTP response
authoritative during sampling. Compare the typed rows, response shape and
displayed value for allowed, denied and empty cases. Record mismatches,
candidate read failures and request latency with the switch off and on.
On any unexpected mismatch or access decision, disable sampling and drain
the candidate. Recheck that the KPI still loads and candidate reads stop.
Production qualification requires this evidence from the intended
deployment through the saved chart's normal user-facing route.
