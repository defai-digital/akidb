# AkiDB-A chart example

Start with a chart the application already understands. This example
compares paid sales and order counts across countries. It runs locally
with the candidate SDK and the DuckDB peer. No BI server is required.

## Download a tested starter

Download the [AkiDB-A 1.1.0-rc.1 ZIP](https://github.com/defai-digital/akidb/releases/download/v2.5.0/akidb-a-1.1.0-rc.1-starter.zip)
and [SHA-256 checksum](https://github.com/defai-digital/akidb/releases/download/v2.5.0/akidb-a-1.1.0-rc.1-starter.zip.sha256)
from AkiDB v2.5.0 into the same directory. The ZIP includes the SDK,
example, lockfile, package receipt and development dependency inventory.
The native DuckDB package is selected during installation. Use the same
archive on macOS Apple Silicon, Ubuntu AMD64 and Windows x64.

On macOS or Linux, verify the archive before extracting it.

```sh
file=akidb-a-1.1.0-rc.1-starter.zip
shasum -a 256 -c "$file.sha256" && unzip "$file" -d akidb-a-starter
cd akidb-a-starter
```

In Windows PowerShell, use the following commands.

```powershell
$file = 'akidb-a-1.1.0-rc.1-starter.zip'
$expected = (Get-Content -LiteralPath "$file.sha256" -Raw).Split(' ')[0]
if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $expected) {
    throw 'AkiDB-A checksum mismatch'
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
[installation instructions](../../products/akidb-a/README.md#installation).
Keep the application on its previous version if a checksum, installation
or example check fails.

For a development build, [create the starter from a checkout](#try-it-as-an-installed-client).
Signed-in users can also download the per-runner starter artifacts from
a successful [CI run on main](https://github.com/defai-digital/akidb/actions/workflows/ci.yml?query=branch%3Amain+event%3Apush).
These expire after 14 days and may contain newer code.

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
cd products/akidb-a
npm ci --ignore-scripts
node examples/chart-demo.mjs
```

The [demo](../../products/akidb-a/examples/chart-demo.mjs) creates an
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

Use a new output directory. The [package check](../../products/akidb-a/scripts/verify-package.mjs)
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
after installation. See the [starter instructions](../../products/akidb-a/examples/README.md)
for commands that keep the generated fixture.

## Translate one approved query

The [planner](../../products/akidb-a/examples/chart-query.mjs) is a
portable example supplied with the starter. A host application chooses
the registered model, policy, input snapshot and budget. It must validate
the whole chart context first, including the dataset, requested output,
time range and any transformations. Never extract a single query while
ignoring other requested work or required permissions.

```js
import { analyze } from 'akidb-a';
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
An accepted plan still goes through the [SDK checks](akidb-a-catalog.md)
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

AkiDB-A does not install a chart route into AX BI. The [owner comparison](../../products/akidb-a/test/ax-bi-runs.test.mjs)
feeds a synthetic snapshot to a built AX BI checkout. The
[mapped-query tests](../../products/akidb-a/test/catalog-duckdb.test.mjs)
exercise both the direct and optional host paths. The
[warehouse comparison](../../products/akidb-a/test/ax-bi-charts.test.mjs)
checks 80 compatible synthetic queries, three denied grants and a return
to the original path. One filtered count also passes through the warehouse
response formatter on both paths. The comparison excludes display SQL.
This leaves the full HTTP request, rendered chart, desktop CSV path and
other application templates to qualify separately.

A safe rollout starts with the existing authorized route serving the
response. Compare candidate rows against the same source revision and
scope. Record empty results separately. Review mismatches in types, NULL
order, time zones and totals before enabling any selected template.
If the planner returns `null`, keep the original authorized route. Treat
access denial, cancellation, an invalid snapshot or an exceeded limit as
an error. Do not strip filters, increase limits or switch identities to
obtain a result.
