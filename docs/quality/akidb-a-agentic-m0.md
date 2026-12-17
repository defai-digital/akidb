# AkiDB-A agentic analytics M0

M0 pins the release baseline, compares direct DuckDB and equivalent SQL
rollups, and establishes typed analysis-session contracts. The DuckDB
dependency uses the version locked by the AkiDB v2.5.0 release. The analysis
contracts are internal to the SDK source.

## Reproduce the release

Use the source from `v2.5.0`, commit
`55d87e4214205b9e5c98d4f27b237ff9397dc2ea`, and its package lock.

```bash
git worktree add --detach ../akidb-v2.5.0 55d87e4214205b9e5c98d4f27b237ff9397dc2ea
cd ../akidb-v2.5.0/products/akidb-a
npm ci --ignore-scripts
node bench/acceleration.mjs --full > release-acceleration.json
```

The [release measurements](akidb-a-acceleration.md) cover four query shapes
at one and five million rows. Use the published numbers as a historical
reference and rerun the pinned source on the machine used for a comparison.

The release replay on an Apple M5 Max used Node.js 26.15.0, DuckDB 2.0.0,
two DuckDB threads, a 4 GiB memory limit, and 100 warm samples per variant.
All four query shapes agreed across routes. The results below are p95 in ms.

| Facts | Query | Direct SQL | SDK rollup route |
| ---: | --- | ---: | ---: |
| 1,000,000 | Region and month | 16.257 | 4.203 |
| 1,000,000 | Exact distinct accounts | 18.208 | 20.136 (facts) |
| 5,000,000 | Region and month | 186.332 | 12.841 |
| 5,000,000 | Exact distinct accounts | 132.463 | 133.945 (facts) |

The replay confirmed the rollup speedup on region and month and the fact
fallback on exact distinct. Absolute latency varied from the historical run.

## Compare DuckDB baselines

Run these commands from `products/akidb-a` on the M0 source after installing
its locked dependencies and fetching the pinned release commit. The
benchmark verifies the original release lock and matches its DuckDB API,
native binding and libc-detection entries against the current lock.
The receipt records the full current lock hash separately.

```bash
npm run bench:acceleration -- --baseline
node bench/acceleration.mjs --baseline --full > matched-acceleration.json
npm run bench:agentic -- --native matched-acceleration.json
```

B0 answers the reference query directly from DuckDB facts. B1 uses equivalent
daily SQL rollups with the same snapshot validation as the SDK. Exact
`count(DISTINCT ...)` falls back to the facts. The benchmark checks output
parity against independent integer-cent calculations before interpreting
query time. The receipt records validation, build, rebuild and queries as
separate measurements. Cold means the first query on a fresh connection
after fixture setup. The OS can still cache the file. The `--rows` option
selects 100000, 1000000, 5000000 or 10000000 rows. Use `--clients` with 1,
4, 8 or 16 concurrent readers.

The matched single-client run passed all five queries at each scale, with
100 warm samples per query and route. These are region-and-month p95 values
in ms, measured on the same host under concurrent background load.

| Facts | B0 direct SQL | B1 equivalent SQL rollup |
| ---: | ---: | ---: |
| 100,000 | 7.379 | 3.054 |
| 1,000,000 | 36.186 | 5.386 |
| 5,000,000 | 172.654 | 11.465 |
| 10,000,000 | 299.030 | 6.754 |

At ten million facts, exact distinct used the same fact SQL in both lanes
and took 248.196 and 254.027 ms p95. Snapshot validation took 686 to 833 ms
and the initial B1 build including validation took 783 to 947 ms. The
rollup stored 7,300 rows and increased the file by 256 KiB. The 100,000-row
smoke tests also passed with 4, 8 and 16 clients.

## Compare analysis workflows

The comparison reads the native B0/B1 receipt and accepts offline observation
files for B2 (LLM and SQL), B3 (v1.1 RC tool workflow) and B4 (new planner).
Use `--native matched-acceleration.json --manifest-only` to obtain the
task, fixture and answer identities. Append `--observations
path/to/observations.json` to the comparison for each external receipt.
The report identifies any group that lacks observations as unavailable.

Session validation checks the resolved catalog request and the references
among the snapshot manifest, evidence and claims. The
[planner](akidb-a-agentic-m1.md) evaluates the evidence and reconciles
additive claims. The [verified workflow](akidb-a-agentic-m2.md) checks
the resulting graph and replays it with fresh authorization.
The [matched local model comparison](akidb-a-local-comparison.md)
uses the larger 122-task sales holdout and reports the two model workflows
alongside the deterministic planner.

## Exit gates

Run the unit, TypeScript, native DuckDB, independent reference and installed
package tests listed in the [SDK testing guide](../../products/akidb-a/README.md#testing).
Keep quality and evidence checks on the same frozen task inputs when
comparing workflow adapters. The [integration](akidb-a-agentic-m3.md)
and [local qualification](akidb-a-agentic-m4.md) reports record completed
checks and outstanding production and platform evidence.
