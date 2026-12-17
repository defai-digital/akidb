# AkiDB-A local M3 integration checks

The native SDK checks cover a committed S snapshot, authorized R citations and a chart produced by A. The optional compiled host check exercises the same local workflow and a sampled chart shadow. The rollup workload has its own measurement receipt.

## Reproduce

From the repository root, use Node.js 24, Python 3, Rust and the native [build prerequisites](../../CONTRIBUTING.md#build-and-test).

```sh
cargo build --locked -p akidb-cli
npm --prefix products/akidb-a ci --ignore-scripts
npm --prefix products/akidb-a run example:platform
npm --prefix products/akidb-a test
npm --prefix products/akidb-a run test:duckdb
npm --prefix products/akidb-a run bench:rollup-workload -- --full
```

Use `example:platform -- --binary /absolute/path/to/akidb` with a compatible prebuilt CLI. The platform example builds the snapshot producer before observing the two sources. For the optional compiled host, set `AX_BI_ROOT` to the built host checkout and run `npm run example:platform -- --ax-bi` and `npm run test:ax-bi` from `products/akidb-a`. [Platform example](../../products/akidb-a/examples/platform.mjs) · [Package scripts](../../products/akidb-a/package.json)

## Bind committed runs to authorized citations

The `bfc313d` local receipts exercised a verified SQLite backup and a SQLite export from a separate local Turso copy. The S producer commits the references with the facts, excludes the rolled-back run and other workspace, and exports 12 authorized history rows per snapshot. DuckDB resolves revisions against the supplied cutoff and uses ten eligible runs in the grand total. The R CLI retrieved two BM25 passages from a synthetic runbook using deterministic test embeddings. [Snapshot producer](../../products/akidb-s/examples/analytics_snapshot.rs) · [Source workflow](../development/akidb-a-runs.md#5-check-a-report-across-the-three-components)

| Local fact source | Cutoff revision | Successful runs | Eligible runs | Success rate | Verified references |
| --- | ---: | ---: | ---: | --- | ---: |
| SQLite backup | `2` | 2 | 10 | `0.20000000` | 2 |
| Turso export | `3` | 2 | 10 | `0.20000000` | 2 |

The direct SDK and optional compiled host produced identical chart rows for both sources. Each joined report contains a `one_to_many` relationship on `run_id`, a 300,000 ms freshness limit and `common_cutoff: false`. The retrieval observation preceded the fact observation by 5.570 s on the direct SDK run and 5.257 s on the compiled host run. Those stamps describe separate observations. The two references belonged to one run and the chart counted that run once. [Joined evidence contract](../development/akidb-a-runs.md#7-require-a-citation-to-belong-to-a-chart)

The host stages an immutable complete export and supplies separate trusted chart and document authorizers. Both grants bind the caller to the same workspace and fact snapshot, including its version, observation time and cutoff. Publication requires the latest visible, eligible revision of the cited run in the requested period, its exact recorded reference, and matching document and byte-slice hashes. One deadline and response byte budget cover the combined result. The result exposes bounded reference metadata. Native tests cover revocation, invalid membership, freshness rejection, cancellation and oversized output. [Native joined-report tests](../../products/akidb-a/test/run-evidence-duckdb.test.mjs)

## Choose a rollup for a measured workload

The advisor selects a portfolio from declared exact rollups using host measurements of read frequency, latency, build and maintenance cost, and storage. The host builds the selected rollups through an authorized writer and grants receipts against the current snapshot. An ineligible query or a stale receipt uses the fact route. [Advisor contract](../development/akidb-a-rollups.md#choose-rollups-for-a-measured-workload)

The measured workload built over one million facts, appended 100,000 facts and rebuilt the rollup on three independent runs. The advisor selected the daily rollup for 60 monthly queries, 12 sparse queries and one full replacement. The estimated horizon cost was 260.634 ms including build and maintenance, with 759.780 ms for the fact route under the same weights. The measurement includes exact answer checks and stale-snapshot, version and distinct-count fallback. These values apply to that fixture, horizon and SDK measurement boundary. [Rollup workload receipt and timings](akidb-a-rollup-workload.md)

## Check shadow routing and rollback

The host keeps the existing authorized chart result authoritative. It can enable deterministic sampling against a separate read-only candidate owner on the same committed snapshot. The helper checks the workspace, row policy, snapshot and ordered output schema, including types for empty results. It admits one detached candidate at a time and reports parity, mismatches and fixed skip reasons as counts. Turning the switch off cancels active work and fences pending baselines. [Shadow contract](../development/akidb-a-charts.md#exercise-a-shadow-comparison)

The local compiled check matched 80 scoped charts and exercised three denials before a candidate read. In the separate sampling check, six baseline requests produced two candidate reads and two matches, including one empty result. Both owners read copies of the same committed fixture. A focused Node.js 24.16.0 run passed 38 tests across joined evidence, shadow routing, the optional compiled chart path, rollup advice and the native rollup workload. [Shadow tests](../../products/akidb-a/test/chart-shadow.test.mjs) · [Compiled chart fixture](../../products/akidb-a/test/ax-bi-charts.test.mjs) · [Rollup workload tests](../../products/akidb-a/test/rollup-workload.test.mjs)

## Source age and saved-chart checks

At `3031147`, each producer writes its UTC coverage, observation time and
maximum authorized revision in the same transaction as the latest run
change. The Rust test covers a missing marker, a stale marker and rollback.
The host checks both ages against one explicit report time before staging,
then checks their difference against the signed gap in the joined report.
Tests reject two synchronized stale sources, partial coverage and times
one nanosecond outside the allowed interval. An authorized historical
report can use its original reference time.

The additional saved-chart test uses the compiled formatter on a scoped
grouped count. It compares the complete serialized response with the live
baseline through normal sampling, a different workspace, a deliberately
changed aggregate, unsupported ordering and disable during a detached
read. Nine baseline reads produced three candidate reads. The test holds
the candidate callback after the owner returns, then disables sampling,
observes cancellation and drains it. No cancelled result can count as
a match. The callback test passed ten consecutive runs on Node.js 24.16.0.

## Remaining qualification

The production gate still requires a small-traffic shadow on the same permitted snapshot, observation of typed parity and fallback under the real host lifecycle, and a demonstrated rapid rollback before serving candidate results. Human document review must check that sampled citations support the associated claims in context and that freshness and revocation policy are appropriate for the production sources. The local fixtures exercise authorization and byte integrity for synthetic passages. [Production routing policy](../adr/0002-agentic-analytics.md#adoption-and-alternatives)
