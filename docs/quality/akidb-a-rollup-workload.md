# AkiDB-A rollup selection after an append

The [advisor](../development/akidb-a-rollups.md#choose-rollups-for-a-measured-workload)
selected the daily rollup for a synthetic workload of 60 monthly region
queries, 12 sparse region queries and one full replacement. The projected
cost including the initial build was **260.634 ms** against **759.780 ms**
on facts. These totals weight measured medians rounded to microseconds.
They describe one planning horizon and exclude ingestion and queue time.

Run from `products/akidb-a` with the locked dependencies installed.

```sh
npm run --silent bench:rollup-workload -- --full > rollup-workload.json
```

The run used Node.js 24.16.0 on Apple M5 Max, macOS arm64, DuckDB 2.0.0
and the 2.0.0-r.1 Node binding with two threads, 4 GiB memory and spill
disabled. The fixture SHA-256 was
`822a7e4a625a32f34a7010610ef1a9a196fc9a9e20677acdf79b9753f0ad99c8`.

Each of three independent runs built over one million facts, appended
100,000 new facts and replaced the prior rollup with 7,300 grouped rows.
The first pair warmed each plan. The next 60 pairs alternated route order
on the same connection. Both routes reused snapshot checks and disabled
result caching. Every result matched the integer oracle. The harness also
verified fallback for a changed snapshot, mismatched rollup version and
an ineligible distinct count.

| Request | Output rows | Samples per route | Facts p50 ms | Facts p95 ms | Rollup p50 ms | Rollup p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Region by month | 240 | 180 | 12.172 | 12.606 | 2.725 | 3.159 |
| Sparse region by day | 3 | 180 | 2.455 | 2.695 | 1.762 | 2.035 |

Timings include the warm SDK request through the returned result.
Nearest-rank percentiles exclude oracle comparisons. Build and replacement
times include the transaction and a checkpoint. Both follow a checkpoint
and row count on the same connection. The stale-receipt fallback scan
runs after the replacement timer stops. The three initial builds took
40.692, 36.546 and 36.406 ms. Replacements took 41.351, 39.426 and
39.444 ms. In each case the checkpointed file grew by 256 KiB and the
current rollup referenced 256 KiB of persistent data blocks. The space
input estimates a single stored version. Checkpoint growth can hide block
reuse and cannot establish peak disk use.

The estimates include 184.644 ms of reads and 75.990 ms of build and
maintenance. The result depends on frequency, freshness and measured
costs. The [direct SQL comparison](akidb-a-agentic-m0.md) and
[original acceleration targets](akidb-a-acceleration.md) have different
measurement boundaries. These numbers do not establish an engine speedup.
