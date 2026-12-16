# AkiDB-A reused checks and rollups

**1.1 development** · On 16 December 2026 reused snapshot checks met their
target. Rollups were faster than the facts but **missed their target** at one
million rows.

| Target from the [PRD](../product/akidb-a-prd.md#10-proposed-qualification-and-performance-targets) | Measured | Result |
| --- | --- | --- |
| Reusing a check cuts p95 by at least 60%, at one and five million rows | 67% to 92% in all eight series | Met |
| A rollup needs at most 10% of the p95 on facts, at one million rows | 29% to 57% in the three series it can answer | Not met |

## Measurements

Each cell shows **p50 / p95** in milliseconds for 100 warm requests.
*Validated* checks the snapshot on every query. *Reused* and *Rollup* use a
runtime that has already checked it. *Plain SQL* is a hand-written query for
the same rows.

| Rows | Question | Plain SQL | Validated | Reused | Rollup |
| ---: | --- | ---: | ---: | ---: | ---: |
| 1,000,000 | Sales by region | 3.0 / 3.2 | 30.3 / 31.6 | 4.2 / 4.5 | 1.9 / 2.4 |
| 1,000,000 | Sales by region and month | 13.5 / 13.8 | 37.4 / 39.0 | 10.7 / 11.0 | 2.8 / 3.1 |
| 1,000,000 | Month-to-date sales by day | 4.0 / 4.2 | 29.0 / 30.2 | 6.1 / 6.3 | 3.3 / 3.6 |
| 1,000,000 | Distinct accounts by region | 13.5 / 16.0 | 45.2 / 50.0 | 14.6 / 16.6 | 14.5 / 16.4 (facts) |
| 5,000,000 | Sales by region | 12.6 / 12.8 | 171.7 / 179.5 | 13.9 / 14.4 | 2.2 / 2.5 |
| 5,000,000 | Sales by region and month | 63.9 / 65.1 | 200.2 / 216.6 | 43.3 / 45.0 | 3.2 / 3.7 |
| 5,000,000 | Month-to-date sales by day | 15.8 / 16.4 | 160.9 / 172.1 | 17.7 / 18.2 | 3.6 / 4.0 |
| 5,000,000 | Distinct accounts by region | 53.2 / 56.3 | 231.6 / 238.3 | 54.3 / 56.0 | 54.3 / 57.1 (facts) |

The rollup stores 7,300 rows for 20 regions and 365 days. It took 35 to 40 ms
to build from one million facts and 183 to 195 ms from five million, and the
file grew by 256 KiB, the smallest step it can take. At each size it answered 315 of 420
requests. The rest asked for distinct accounts, which stored totals cannot
answer, so they read the facts and gained nothing.

## Why the rollup target was missed

A request through a rollup takes 2 to 4 ms however many facts there are. Most
of that is planning and running a small query. With reused checks the same
questions need only 4 to 11 ms on one million facts, so a tenth of that is out
of reach. At five million rows the rollup took 8% to 22% of the time on facts.

Rollups therefore ship as an optional feature. Add reused checks first.
Consider a rollup for larger tables, or where many callers repeat the same
questions.

## Method

The [benchmark](../../products/akidb-a/bench/acceleration.mjs) creates a new
database for each of five repetitions and measures 20 requests per variant
after one warm-up, rotating the order. Result caching is off. Every response
must equal the plain SQL result. The machine was an Apple M5 Max with 128 GiB
of memory, Node.js 26.15.0 and DuckDB 2.0.0 with two threads and 4 GiB. Other
applications were running, with a load average of 5 to 7 on 18 cores. The
[full report](evidence/akidb-a-acceleration-macos.json) has the source digests.

This is one synthetic dataset, one client and one platform. The local command
has only 128 MiB of memory. There, checking a table of about three million
rows fails with `EXECUTION_FAILED`.

```sh
cd products/akidb-a
npm run bench:acceleration -- --full > acceleration.json
```

The independent [snapshot-check benchmark](../../products/akidb-a/bench/snapshot-checks.mjs)
also compares two alternating date filters under the same grant with direct
DuckDB SQL. It checks each result against independently calculated integer
cents and verifies that both requests reuse the same integrity check.

```sh
npm run bench:snapshot-checks
```
