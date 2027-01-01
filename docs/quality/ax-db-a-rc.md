# AkiDB-A 1.0.0-rc.4 qualification

**Release candidate in [AkiDB v2.4.1](https://github.com/defai-digital/ax-db/releases/tag/v2.4.1)** · 16 December 2026

The [SDK and CLI](../../products/ax-db-a/README.md) support embedded,
host-authorized analytics. The standalone distribution includes a Node.js
tarball, chart starter ZIP, checksums, package receipt and development
dependency inventory. The original stable 1.0 plan called for a native 24-hour run on every
claimed platform.

To try the candidate, [download a tested chart starter](../development/ax-db-a-charts.md#download-a-tested-starter)
or [build a client from source](../development/ax-db-a-charts.md#try-it-as-an-installed-client).
It verifies the packaged CLI against a new DuckDB snapshot. The SDK and
the separate example planner accept different inputs. A successful example
does not establish coverage of an application's saved charts.

## Changes in rc.4

The [v2.4.0 build](https://github.com/defai-digital/ax-db/actions/runs/49790084110)
was cancelled before publication. Tests of its rc.3 SDK found that two
equal JavaScript strings could produce different keys in the optional
runtime cache. A change of data revision could then leave an older entry
available if the host later approved that earlier revision again.

The [runtime](../../products/ax-db-a/src/runtime.mjs) now hashes a
deterministic representation of typed values. The cache remains local to
one runtime. No stored chart or database migration is needed. The
[regressions](../../products/ax-db-a/test/runtime.test.mjs) cover equal
principal and workspace identifiers, changing versions, delayed
authorizations and typed parameters.

On Apple Silicon with Node.js 24.0.0, 24.24.0 and 26.15.0, the same
principal supplied as a literal and as an equal substring hit the same
entry. After the version changed, a new grant for the original version
required a fresh read. The cache retained just one version throughout.

## Changes introduced in rc.3

- [Full rebuilds](../development/ax-db-a-refresh.md) compare the previous
  authorized revision history with the incoming snapshot. Missing
  deletions and edits to superseded revisions fail before publication.
  A failed incremental prefix is rolled back before this comparison.
- [Catalog reads](../development/ax-db-a-catalog.md) distinguish real
  columns from DuckDB's implicit `rowid`. The direct owner
  rejects a missing column and detects duplicate declared keys.
- [Runtime checks](../development/ax-db-a-runtime.md) cover delayed
  grants after cache eviction and cancellation on shared signals. The
  same cancellation tests cover refresh and evidence resolution.
- [Statistical checks](../development/ax-db-a-statistics.md) cover
  offset-sensitive medians, Welch means, period differences and pooled
  windows. The period oracle uses independent rational arithmetic.
- The release job verifies the extracted chart starter with the locked
  peer and compares the embedded SDK, checksum, receipt and development
  inventory with the standalone files.

An isolated macOS client created a materialized chart in rc.2, upgraded
to rc.3, restored the rc.2 npm manifests and then reinstalled rc.3. The
original deletion survived reopening. A snapshot that omitted the
deletion failed, and the corrected history produced one failed run.
Both versions read that result. On the same client the large-offset
period comparison returned `1` on rc.2 and `0.3333333333333333` on rc.3.

## Changes in rc.2

* DuckDB can omit the leading zero when casting `DECIMAL(p,p)` to text.
  Valid groups, extrema and profiles could fail with `INVALID_RESULT`.
  At scale 38, sums and the operands of averages and ratios could also
  fail. The [decoder](../../products/ax-db-a/src/analysis.mjs) restores
  the leading zero for matching numeric results. Text labels and the
  validation of caller literals are unchanged.
  The [reference suite](../../products/ax-db-a/test/reference.test.mjs)
  compares all 38 scales with [Python Decimal](../../products/ax-db-a/test/support/decimal-reference.py),
  including near-zero fractions, signed divisors, rankings and policy filters.
* The Windows package check now resolves both the expected and actual
  peer paths. A short NTFS path and a long path can name the same file.
  The [CI matrix](../../.github/workflows/ci.yml) also checks path aliases
  on macOS. Package export requires an empty directory.
* A macOS client installed rc.2 over rc.1 and reinstalled using the
  lockfile. With the same database and policy, `DECIMAL(6,6)` profiles
  and extrema succeeded. Restoring the rc.1 manifests reproduced the
  earlier error. Reinstalling rc.2 restored the expected results.

## What passed locally

| Area | Evidence and boundaries |
| --- | --- |
| A01–A03 · model and authorization | The [catalog](../development/ax-db-a-catalog.md) checks typed columns, workspace, dataset versions, grain, one-hop relationships and profile permissions. The model is host-owned. No arbitrary joins or SQL are accepted from the caller. |
| A04–A05 · aggregates and distributions | [Direct DuckDB tests](../../products/ax-db-a/test/catalog-duckdb.test.mjs) cover exact integer and decimal measures, half-even fractions, ratios, extreme values, distinct counts, NULLs, buckets, top K, rollups, cubes and missing data. The [Python oracle](../../products/ax-db-a/test/support/catalog-reference.py) checks 120 plans and 18 profiles. |
| A06–A07 · owner and shadow chart | Wrong-scope, denied, cancelled, expired, truncated and over-budget requests fail closed. The owner checks cover independent SQL, current revision, subtotals and a route switch back to the original chart. |
| A08 · cross-engine evidence | [Two AkiDB-S snapshots](../development/ax-db-a-runs.md#5-check-a-report-across-the-three-components) each produce two successes in ten runs. Two independently observed AkiDB-R citations leave that number unchanged. Changed bytes and revoked access fail verification. |
| A09 · result reuse | [Runtime checks](../../products/ax-db-a/test/runtime-duckdb.test.mjs) cover grants, corrections, deletion, model revisions and budget changes. Reuse defaults off. |
| A10–A13 · statistics | [Reference tests](../../products/ax-db-a/test/statistics-reference.test.mjs) compare calendar intervals, detection on seeded data, decimal contributions, correlation and Welch intervals. See [assumptions and measured errors](../development/ax-db-a-statistics.md). |
| A14 · incremental runs | [189 incremental comparisons](../../products/ax-db-a/test/refresh-duckdb.test.mjs) match recomputation. [Restart tests](../../products/ax-db-a/test/refresh.test.mjs) interrupt creation and publication, lose acknowledgement and verify recovery. Local SQLite state requires hard links. |
| A15 · operations | The [load and upgrade checks](../development/ax-db-a-runtime.md) measured 1, 4, 8 and 16 clients. Reopening the v2.3.0 compiler after the candidate preserved all 3,378 result rows and the original database bytes. |

The direct macOS read path matched independent calculations over 992 run
queries, 96 run profiles and 2,109 evaluated catalog groups. The
catalog included 39 ranked plans and 27 each for detail, rollup and cube.
[Ten million deliveries](../development/ax-db-a-runs.md#4-work-within-an-owner-memory-limit)
matched exact expected counts with 16 partitions and spill disabled.
[SF1 and SF10](ax-db-a-tpch.md) compare an internal chart derived from
TPC-H Q1 against direct SQL. These tests use synthetic inputs.

## Platform scope

| Target | Local evidence | Remaining scope |
| --- | --- | --- |
| Apple Silicon, macOS 26+ | Apple M5 Max on macOS 27.2.1, Node.js 24.24.0, Python 3.12 and direct DuckDB 2.0.0. | Native 24-hour run, application-specific production rollout. |
| Windows x64 | Windows 11 Pro build 26300, Node.js 26.5.1, Python 3.12.10, direct DuckDB 2.0.0. The Windows run identified a missing calendar era in ICU 78.3. The corrected Gregorian conversion passed the repeated period and reference tests. | Native 24-hour run and any application-specific owner. |
| Ubuntu 24.04 AMD64 | Check the [specific candidate run](https://github.com/defai-digital/ax-db/actions/workflows/ci.yml?query=branch%3Amain+event%3Apush) for hosted Ubuntu, Windows Server 2025 and macOS 26 with Node.js 24. | Native 24-hour run and any application-specific owner. |

The CI jobs check the standalone package and exercise the embedded read
path. The local Apple Silicon tests use direct DuckDB.
The [package verifier](../../products/ax-db-a/scripts/verify-package.mjs)
compares two independent packs on one host. Platform-specific npm archives
may have different byte hashes. Verify the checksum of the artifact being
installed. The SDK source and driver hashes identify the candidate for the
[duration gate](../development/ax-db-a-soak.md).

### Installed package and chart scope

On Apple Silicon, 134 direct tests passed with Node.js 24.0.0. Node.js
24.24.0 and 26.15.0 each passed the direct checks. Windows 11 Pro x64 passed 134 direct tests on Node.js
26.5.1. Its 60-second smoke test verified 2,196 requests. An online starter install
and an offline reinstall returned identical results. Installation checks
cover the SDK without a native peer, the CLI with the pinned DuckDB peer and
a standalone starter with its own lockfile. This candidate has 25 installed
files and 16 public exports. The package receipt identifies the following
inputs, independent of the tarball compression.

| SHA-256 input | Digest |
| --- | --- |
| Installed file manifest (`content_sha256`) | `31cd37d024463bc7c25e630408c0d9b79be884d9a7fc13ed32eb62dc4e35a14e` |
| SDK files and source lock (`sdk_sha256`) | `9fb6142372967b4dd1ec0e18520077650028d081dfc4bf703b6d36f8836e7c13` |

The [packaging check](../../products/ax-db-a/scripts/verify-package.mjs)
runs the starter in isolation before a parent project installs DuckDB.
It first confirms that an omitted native binding produces installation
guidance. It then reinstalls with optional packages enabled and checks the
paid order total. See the [offline rehearsal](../development/ax-db-a-charts.md#check-an-offline-installation)
and [isolated qualification instructions](../development/ax-db-a-soak.md#prepare-an-isolated-copy).

The [example planner tests](../../products/ax-db-a/test/chart-query.test.mjs)
check an allowlist of named dimensions, metrics, comparisons and sort
orders. The [DuckDB tests](../../products/ax-db-a/test/catalog-duckdb.test.mjs)
check execution and permission handling. A local comparison
of 80 synthetic requests matched all 184 returned rows. Twelve requests had empty results. One
additional saved count matched the formatted table data, column metadata
and applied filters, excluding the displayed SQL. That comparison
uses one controlled snapshot and a compatible set of definitions. It
excludes production request coverage, post-processing, HTTP responses and
the rendered chart. Keep unsupported requests on the authorized host route.

## Dashboard comparison on rc.1

On the same M5 Max, the [ten-chart driver](../../products/ax-db-a/bench/dashboard.mjs)
compared ten serial queries with one `GROUPING SETS` query plus separation
of the returned rows into ten arrays. Each scan used the same authorized
source and binding. The ten charts were the four individual dimensions
(region, channel, plan and tier) and their six unordered pairs. One in ten
rows belonged to another workspace. A separate JavaScript calculation
checked every group, including NULLs. Verification ran outside each timer.

Each series used five fresh files, a warm-up pair per file and 20 measured
pairs per file. Execution order alternated. Each route used one client,
two engine threads, 128 MiB of DuckDB memory, zero disk spill and no
result cache. Entries show **p50 / p95 / p99** in milliseconds for 100
measurements of each strategy.

| Rows | Read path | Ten serial queries | One combined query | p95 reduction |
| ---: | --- | ---: | ---: | ---: |
| 100,000 | Direct | 9.237 / 10.311 / 10.503 | 5.748 / 6.269 / 6.607 | 39.2% |
| 1,000,000 | Direct | 36.186 / 37.975 / 38.629 | 24.478 / 25.170 / 25.495 | 33.7% |

All 200 direct combined calls finished sooner than their paired serial
calls. Only compatible count queries qualify for this comparison.
Different filters, scopes, inputs and measure definitions require separate
evaluation. The test excludes rendering, model inference and a live BI
dashboard. See the [uncached SDK comparison](ax-db-a-overhead.md) for
identical SQL through the direct API.

## Reproduce

Start from a checkout with the v2.3.0 Git history. Use Node.js 26 or later,
npm and Python 3. The three-component example also requires Rust and the
AkiDB-R CLI.

```sh
cd products/ax-db-a
npm test
npm ci --ignore-scripts
npm run test:types
npm run test:duckdb
npm run test:reference
npm run test:pack -- --output /path/to/fresh-output
node examples/chart-demo.mjs
npm run check:upgrade
npm run check:scale -- --full
npm run bench:dashboard
npm run bench:dashboard -- --full
npm run bench:load
npm run bench:overhead -- --full
```

Run the duration check
separately on a frozen candidate. The [operator guide](../development/ax-db-a-soak.md)
explains the activity and continuity checks.

## Promotion and rollback

1. Verify the candidate package, source manifest, licenses, tests and
   [platform evidence](../platform/SUPPORT.md). Review any unresolved
   correctness, authorization, data-loss or availability issues.
2. Collect matching native 24-hour reports. Keep a record of the actual
   machine and runner. Inspect all failure output and discarded trials.
3. For an application rollout, keep the existing owner and policy. Run
   the candidate in shadow on the identical snapshot. Compare typed rows,
   totals and authorization outcomes before changing the displayed route.
4. To revert, stop new work, drain the runtime, close the materialization
   and return to the previous still-authorized path. Rebuild disposable
   state from a complete source if its schema or coverage changed. A
   denied request must remain denied. The original compiler has no
   registered metric or incremental API.
5. For a local npm rollback, retain the old tarball and both project
   manifests. Restore `package.json` and `package-lock.json` together with
   the tarball at its locked path. Run `npm ci --ignore-scripts`, restart
   the application and repeat a known query and denial before resuming.

A16–A18 remain separate research work. Forecasting, causal inference,
automatic cross-engine delivery and a managed network service are outside
this candidate.
