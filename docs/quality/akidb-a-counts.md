# AkiDB-A count baseline

**M0 · 16 December 2026, Tokyo** · One synthetic chart, one client,
macOS 27.2.1 on an Apple M5 Max with 128 GiB RAM. The question is whether
one grouping-sets query returns the same model and outcome counts as
three sequential queries and what each plan costs on each read path.

## Results

Elapsed time in milliseconds. Each cell shows **p50 / p95** for 120 warm
observations, using nearest rank. The last column counts pairs in which
the combined query took longer. See the [measurements and hashes](evidence/akidb-a-counts-macos.json).

| Rows | Path | Three reads | One read | Slower pairs |
| ---: | --- | ---: | ---: | ---: |
| 100,000 | Direct | 3.693 / 4.170 | 2.580 / 2.857 | 0 |
| 100,000 | AX BI | 6.590 / 7.805 | 5.042 / 5.582 | 0 |
| 1,000,000 | Direct | 11.739 / 12.384 | 7.571 / 7.976 | 0 |
| 1,000,000 | AX BI | 14.908 / 15.784 | 10.374 / 10.993 | 0 |
| 10,000,000 | Direct | 95.238 / 96.687 | 59.186 / 60.114 | 0 |
| 10,000,000 | AX BI | 98.586 / 102.313 | 61.952 / 64.590 | 0 |

All 720 timed pairs matched the independent reference. There were no
failed reads. At ten million rows the combined AX BI read reduced median
elapsed time by **37.2%**. Peak RSS for the entire Node process, including
fixture creation and verification, was 256,128 KiB.

## What the timings include

- **Direct** uses a retained read-only DuckDB connection and decodes rows
  with `getRowObjects()`.
- **AX BI** calls the built `LocalDuckDbOwner.executeRead` with the
  `chart-v1` profile in process, including admission, Arrow IPC encoding,
  decoding and materializing rows. The existing chart route remains unchanged.
- **Both** include DuckDB statement preparation and execution. Each plan
  starts with pre-generated SQL. Three reads include assembling their
  combined rows. Setup, warming, result sorting, validation, HTTP and UI
  rendering are outside the timer. Compare plans **within** each path.
  The paths differ in result encoding and connection management.

The [fixture](../../products/akidb-a/test/support/counts.mjs) uses sequential
IDs starting at 2⁵³, two workspaces, a frequent model, 1,021 less frequent
model IDs and actual NULLs. Bindings exclude row zero and the other
workspace. Both plans must agree with independent JavaScript counts at
every level, including distinct NULL detail and subtotal keys. Every
repetition checks the effective settings and a BIGINT above 2⁵³.

For each input size, the [runner](../../products/akidb-a/bench/counts.mjs)
creates six fresh files with the same deterministic input order, one per
repetition. Each path opens the same file in turn, alternating which path
goes first. After one warm-up pair it times 20 pairs with alternating plan
order. A mismatch or read error stops the run and leaves the report
without `verified: true`. Node.js 26.15.0, DuckDB 2.0.0, Node API
2.0.0-r.1 and Arrow 21.2.0 were used. Both paths ran with two threads,
a 128 MiB DuckDB memory limit and spill disabled. OS caches remained warm.

This measures count rollups on one host. It cannot establish the cost of
revision selection, metric calculation, a cold start, concurrent clients,
production AX BI traffic or a ten-chart dashboard. The [proposed release
criteria](../product/akidb-a-prd.md#10-proposed-qualification-and-performance-targets)
require separate evidence.

## Reproduce

From the repository root, use Node.js 24 or later. The direct path uses
the locked development dependencies. The two-path comparison uses the
same DuckDB library from a built AX BI `ax-services` checkout for both
paths. The report identifies the compiled owner by SHA-256.

```sh
cd products/akidb-a
npm ci --ignore-scripts
npm run --silent bench -- --full > direct.json
AX_BI_ROOT="$HOME/code/ax-bi" npm run --silent bench -- --full --ax-bi > comparison.json
```

Without `--full` the runner performs a short parity check on 100,000
rows and omits percentiles. `npm run test:ax-bi` separately exercises
the owner's HTTP read contract using an in-process test server.
