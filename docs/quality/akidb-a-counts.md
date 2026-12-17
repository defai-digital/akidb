# AkiDB-A count baseline

**M0 · 16 December 2026, Tokyo** · One synthetic chart, one client,
macOS 27.2.1 on an Apple M5 Max with 128 GiB RAM. The question is whether
one grouping-sets query returns the same model and outcome counts as
three sequential queries and what each plan costs.

## Results

Elapsed time in milliseconds. Each cell shows **p50 / p95** for 120 warm
observations, using nearest rank. The last column counts pairs in which
the combined query took longer. See the [measurements and hashes](evidence/akidb-a-counts-macos.json).

| Rows | Three reads | One read | Slower pairs |
| ---: | ---: | ---: | ---: |
| 100,000 | 3.693 / 4.170 | 2.580 / 2.857 | 0 |
| 1,000,000 | 11.739 / 12.384 | 7.571 / 7.976 | 0 |
| 10,000,000 | 95.238 / 96.687 | 59.186 / 60.114 | 0 |

All 360 timed direct pairs matched the independent reference. There were no
failed reads. At ten million rows the combined direct read had a median of
59.186 ms, against 95.238 ms for the three separate reads. Peak RSS for the
Node process that produced these timings, including fixture creation and
verification, was 256,128 KiB. That process also timed another read route,
so the figure is not the direct route alone.

## What the timings include

The direct route uses a retained read-only DuckDB connection and decodes
rows with `getRowObjects()`. Timings include DuckDB statement preparation
and execution. Each plan starts with pre-generated SQL. Three reads include
assembling their combined rows. Setup, warming, result sorting, validation,
HTTP and UI rendering are outside the timer. Compare the two plans on this
route.

The [fixture](../../products/akidb-a/test/support/counts.mjs) uses sequential
IDs starting at 2⁵³, two workspaces, a frequent model, 1,021 less frequent
model IDs and actual NULLs. Bindings exclude row zero and the other
workspace. Both plans must agree with independent JavaScript counts at
every level, including distinct NULL detail and subtotal keys. Every
repetition checks the effective settings and a BIGINT above 2⁵³.

For each input size, the [runner](../../products/akidb-a/bench/counts.mjs)
creates six fresh files with the same deterministic input order, one per
repetition. The direct route and another read route opened the same file in
turn, alternating which route went first. This page reports the direct
route. After one warm-up pair it timed 20 pairs with alternating plan
order. A mismatch or read error stops the run and leaves the report
without `verified: true`. Node.js 26.15.0, DuckDB 2.0.0 and Node API
2.0.0-r.1 were used. The direct route ran with two threads, a 128 MiB
DuckDB memory limit and spill disabled. OS caches remained warm.

This measures count rollups on one host. It cannot establish the cost of
revision selection, metric calculation, a cold start, concurrent clients
or a ten-chart dashboard. The [proposed release
criteria](../product/akidb-a-prd.md#10-proposed-qualification-and-performance-targets)
require separate evidence.

## Reproduce

From the repository root, use Node.js 24 or later. The direct route uses
the locked development dependencies.

```sh
cd products/akidb-a
npm ci --ignore-scripts
npm run --silent bench -- --full > direct.json
```

Without `--full` the runner performs a short parity check on 100,000
rows and omits percentiles.
