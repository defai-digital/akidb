# AkiDB-A uncached run analysis

## Measurements

On 16 December 2026, all 400 measured direct pairs and 20 warm-up pairs
returned the expected bytes. There were no failed requests. The
one-million-run series with one delivery per run reached the proposed
threshold of 100 ms for baseline p95, at 115.054 ms, and met the SDK
overhead target at 0.9998×. The one-million-run series with four
deliveries per run had a baseline p95 of 74.777 ms, below that threshold.

Each timing cell shows **p50 / p95** in milliseconds for 100 measured
requests. The last column counts pairs in which the SDK took longer.

| Input rows | Deliveries per run | Baseline | SDK | p95 change, ms | p95 ratio when eligible | Slower pairs |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100,000 | 1 | 23.635 / 25.356 | 23.729 / 25.739 | +0.383 | – | 66 |
| 100,000 | 4 | 17.233 / 18.106 | 17.296 / 18.007 | -0.099 | – | 58 |
| 1,000,000 | 1 | 110.720 / 115.054 | 110.694 / 115.025 | -0.029 | 0.9998× | 45 |
| 1,000,000 | 4 | 69.914 / 74.777 | 69.611 / 73.289 | -1.488 | – | 48 |

For the three direct series whose baseline p95 stayed under 100 ms, the p95
change ranged from −1.488 ms to +0.383 ms. Small negative differences are
consistent with timing variation. For example, the SDK took longer in 45 of
the 100 direct pairs at one million runs and one delivery per run, even
though its p95 was 0.029 ms lower. These data support a bounded overhead
claim for the one qualifying series. They do not establish a speedup.

The machine was an Apple M5 Max with 128 GiB RAM running macOS ARM64,
Darwin 27.2.0. The run used Node.js 24.24.0, DuckDB 2.0.0 and
`@duckdb/node-api` 2.0.0-r.1. Process peak RSS was 312,336 KiB including
seeding and verification. The process also timed another read route, so
that figure is not the direct route alone. These results cover one
synthetic rollup on this host. Cold starts, concurrent clients, larger
payloads and other platforms need separate evidence.

## What the comparison measures

The [runner](../../products/akidb-a/bench/overhead.mjs) times the same
model rollup on a warm direct read route with one client. The baseline
starts from trusted query text and bound parameters generated in advance.
The SDK starts from the typed `analyzeRuns` request. Both prepare and
execute four sequential partition statements. Both merge exact integer
counts, call the same finalizer for ordering and half-even rounding, and
encode the same application rows as UTF-8 JSON before stopping the clock.

SDK timing includes request validation, authorization against an in-process
grant, SQL generation, source and result checks, deadline management,
provenance and the additional response-size check. The application pays
for those services on the SDK path. Fixture creation, opening the file,
warm-up, benchmark assertions and hashing stay outside the timer. No
HTTP handler, user interface or remote permission service participates.

On the direct route both variants use `getRowObjects()` on the
[local reader's](../../products/akidb-a/src/local.mjs) retained DuckDB
read-only connection. Compare the baseline with the SDK on this route.

The runner keeps the input unchanged throughout each repetition so all four
partitions reflect the same data version. The measurements cover SDK
overhead on the direct route.

## Population and checks

A 100,000 or 1,000,000 row input has either one or four deliveries per
run. In the four-delivery history, revision 1 precedes revision 2, a
duplicate of revision 2 and a later state at revision 9. The cutoff of 8
excludes that last delivery. Each group of ten runs has eight using model
A and two using B. Two A runs fail and all other runs succeed. Independent
expected output therefore has rates of 75%, 100% and 80% overall.

Each repetition creates a fresh DuckDB file with one writer thread.
The harness also timed another read route in the same process and alternated
which route ran first. This page reports the direct route. It checks
delivery order, effective limits and a BIGINT above 2⁵³. Within that route
it warms both variants once, then times 20 pairs with alternating order.
Five repetitions give 100 observations per variant per series. The
SDK cache stays disabled and both the engine and OS may reuse warm pages.
All reads use two threads, a 128 MiB DuckDB memory limit and disabled
spill, external access and automatic extension loading.

Every shot must issue the same ordered SQL and typed bindings, return the
same partition rows as warm-up and match the independently expected JSON
bytes. Errors abort the run. The JSON report records source, query, typed
binding, seed and result hashes, software versions, execution settings,
trial order and individual timings. `verified` records correctness. The
separate `within_target` field evaluates the
[proposed p95 criterion](../product/akidb-a-prd.md#10-proposed-qualification-and-performance-targets)
only when baseline p95 reaches 100 ms. The threshold is SDK p95 at most
1.15 times that baseline. For faster series compare absolute milliseconds.
Overhead is the difference of the two nearest-rank p95 values.

## Reproduce

Use Node.js 24 or later from `products/akidb-a`. The process writes JSON
on standard output and progress on standard error.

```sh
npm ci --ignore-scripts
node bench/overhead.mjs --full > overhead.json
```

Omit `--full` for one repetition of two measured pairs per series with no
percentile or threshold claim. Keep the machine awake and avoid competing
load during measurements.
