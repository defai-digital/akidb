# AkiDB-A M4 local qualification

This historical report covers the [local checks](#current-sdk-and-release-checks)
for the release candidates. None completed the three native 24-hour runs
required at the time. The [release procedure](../runbooks/release-soak.md)
now requires four hours per native target. See the
[1.1.0 qualification record](ax-db-a-1.1-rc.md) for the results.

The first receipts cover `3d65867ee7bddb40dbcdfe4cad97f3bbf38514f4` on 17 December 2026 UTC.
The candidate package was `1.1.0-rc.1`. Tests used an Apple M5 Max with 128 GiB RAM, macOS arm64,
Darwin 27.3.0, Node.js 24.16.0, DuckDB 2.0.0 and `@duckdb/node-api` 2.0.0-r.1.

The package, duration and upgrade receipts identify this snapshot with SDK SHA-256
`5c1e3f2b8730be931a243117cb69d20626d0023a197681ffbbc4501e8618cda2` and package lock SHA-256
`c629931ff7f7b6af47f4d177925d5cc5cf2a4b05a4a657cf7fe9bdac5ca32eb5`.
The SDK fingerprint covers package metadata, including benchmark scripts in `package.json`.
The subsequent benchmark metadata update changes that fingerprint. The overhead runner
independently records a five-file run-path hash of `53b87882053f5c3fe26d97dedb97124daaae354e956e3d3f8fc080081b3a7d19`.

## Live-fact query overhead

The [matched runner](../../products/ax-db-a/bench/overhead.mjs) read live `agent_runs` facts without stored
rollups. SQL grouping sets produced model groups and a grand total for exact success rate and run count.
Each variant executed the same four sequential partition statements with identical typed bindings and
encoded the same rows as UTF-8 JSON. SDK timing includes request validation, authorization, SQL generation
and result checks. Fixture creation, warm-up and verification were outside the timer. Both routes used
one client, warm read-only connections, two DuckDB threads, 128 MiB, zero spill and disabled result caching.
The four-delivery history includes a superseded state, a duplicate and a later delivery beyond cutoff 8.

Each of three runs contributed 100 measured pairs per input shape and route. All 2,400 measured pairs and
120 warm-up pairs matched the independent expected result bytes. The first run overlapped the duration
smoke. The table pools 300 direct pairs per shape and takes the 285th ordered latency from each arm.
Ranges cover the three individual runs.

| Input deliveries | Deliveries per run | Direct pooled p95 baseline / SDK, ms | Direct pooled change, ms | Direct pooled ratio | Individual direct p95 baseline / SDK range, ms | Optional owner ratio range |
| ---: | ---: | ---: | ---: | ---: | --- | ---: |
| 100,000 | 1 | 57.532 / 58.381 | +0.850 | 1.015× | 47.596–58.732 / 46.707–61.486 | 0.716–1.043× |
| 100,000 | 4 | 43.935 / 44.701 | +0.766 | 1.017× | 27.672–54.600 / 28.457–60.241 | 1.000–1.058× |
| 1,000,000 | 1 | 199.256 / 200.740 | +1.484 | 1.007× | 163.171–220.040 / 177.466–209.669 | 0.999–1.170× |
| 1,000,000 | 4 | 128.206 / 127.107 | −1.099 | 0.991× | 109.224–128.778 / 104.926–130.188 | 0.996–1.312× |

The 1.15× criterion applies to direct series with baseline p95 at least 100 ms. Both pooled million-delivery
series and all six eligible individual direct series met it. The shorter series use absolute overhead.
On the optional owner path, the first run at one million deliveries with four deliveries per run reached
1.312×, and the third run with one delivery per run reached 1.170×. Both exceeded the numerical 1.15×
reference. These observations cover synthetic SDK overhead on one host with warm pages. Timing variation
limits conclusions about speedups, cold starts, concurrency, other workloads and deployment paths.

## Scale, package and rollback

- The scale check verified 10 million deliveries on each route, with 16 partitions under the same memory
  and spill limits. One delivery per run yielded 10 million runs and a `0.66666660` success rate. Four
  deliveries per run yielded 2.5 million runs and `0.66666640`. This is correctness and capacity evidence.
- The rollback rehearsal used a 100,000-row fixture with 3,378 verified output rows. It switched from the
  pinned `0.1.0` count compiler at `001021e6` to the catalog route and back on both host paths. Each route
  preserved result and file hashes. A cache hit still required a grant, and revocation denied the request
  and cleared the cache. This rehearsal kept the native engine and storage format fixed.
- The isolated package receipt verified reproducible packing, SDK import without optional peers, installed
  CLI, MCP and gRPC checks and the chart starter. The tarball SHA-256 is
  `770bc0243dc0fd74e2efa566d30d397ff2fba0e60eaae4716ad4568c57298471`.

## Native duration smoke

The direct [soak driver](../development/ax-db-a-soak.md) ran for 600.038 seconds of wall time and 600.034
seconds of monotonic time. It verified 5,913 waves, 23,652 requests and 60 comparisons with fresh rebuilds.
Ten probes exercised 10 diagnoses, 10 successful replays, 10 evidence lookups, 10 denied replays and 80
analysis SQL reads. Each probe also checked an expected timeout, a cancelled refresh and a denied refresh.
Wave p50, p95 and p99 were 14.008, 28.295 and 40.731 ms. Peak RSS was 387,440 KiB. The runtime drained and
closed with zero unexpected failures, and the before and after manifests matched. The receipt reports
`mode` as `smoke` and `completed_24h` as `false`.

## Checks after adding the offline handoff

Commit `bfc313d0959f5c6a66420ef98e6d004495569c1a` added the
[offline evaluation](ax-db-a-verified-handoff.md) and a package script. It kept the same lockfile,
runtime sources and soak driver. Its SDK SHA-256 is
`67ec542ae447fd49715295894f10305130e6c2aa178bd1ce91aa89de95177154`.
The reproducible tarball SHA-256 is
`b0754ec713aa463fa03ff889f6aff33001ec16cf5874bdc0d6a0f61f68ef0931`.
The pack, upgrade and new smoke receipts agree on this SDK fingerprint. Both host paths preserved
the database file through the rollback rehearsal. A separate compatibility test loaded the pinned
v2.5.0 SDK and reopened and advanced the same format-1 refresh state with both SDKs.

The second macOS smoke covered 5,890 waves and 23,560 requests in 600.092 seconds of monotonic time.
It passed 10 probes, 60 rebuild comparisons and 80 analysis SQL reads. Wave p50, p95 and p99 were
15.401, 28.017 and 38.830 ms. Peak RSS was 388,960 KiB. Both smoke reports remain distinct.
On Node.js 24.16.0 and 26.14.0 the 260 unit tests, 226 DuckDB tests and TypeScript checks passed.
Node.js 24 also passed 17 reference tests and 58 optional owner tests.

## Lower-load overhead recheck

Three more runs at `3031147` used the same harness and optional owner binary with
the same five repetitions of 20 timed pairs per shape and route. The five-file
run-path SHA-256 was `d0566f3efbe2f4aa5ed691e800458335bde99f7ff74e8d907ab9b6e4cde48efa`.
All 2,400 pairs matched. Each cell below gives the range of the three individual
p95 changes in ms, calculated as SDK minus the corresponding direct SQL baseline.

| Deliveries | Per run | Direct change, ms | Optional owner change, ms |
| ---: | ---: | ---: | ---: |
| 100,000 | 1 | −0.026 to +0.442 | −0.174 to +0.588 |
| 100,000 | 4 | −0.177 to +0.301 | −0.203 to +0.314 |
| 1,000,000 | 1 | −0.540 to +0.774 | +0.163 to +0.693 |
| 1,000,000 | 4 | +0.211 to +0.405 | −0.264 to +0.421 |

Only the million single-delivery runs reached 100 ms at baseline p95.
All six eligible comparisons met 1.15×. The ratios ranged from 0.9953× to
1.0069× direct and 1.0014× to 1.0060× on the optional owner. Keep the two
earlier owner misses in the deployment assessment. Host load varied across runs.

## Current SDK and release checks

### Evidence binding at bf3a6d3

The SDK at `bf3a6d36b25f6699586f1a1e574db6489d8edb9c` binds evidence to
the request that authorized it. The package, upgrade and duration receipts
agree on SDK SHA-256 `11100a07317767be29c4aeeffef4780c0522f9aa7f1bf503f02e97f6e16d3f77`.
The lockfile digest above is unchanged. Both development and release-mode
packing of `1.1.0-rc.1` produced the same receipt and tarball with SHA-256
`d7b669fe5b647ee841628699df0d7b82670d6ed54984fc5c167f86c394095d35`.
The direct and optional upgrade paths preserved the database file on rollback.

On macOS arm64, Node.js 24.16.0 and 26.14.0 each passed 260 unit, 255 DuckDB
and 59 optional owner tests and the TypeScript checks. Node.js 24 passed 17
independent reference and upgrade tests. The optional owner checks used a
locally built checkout. Both host paths read the committed SQLite and Turso
fixtures and recovered the two expected references per report.

The two 600-second macOS runs below used the same SDK and native addon.
Each completed ten probes, 60 rebuild comparisons, 80 analysis SQL reads
and a clean shutdown with zero unexpected failures. They overlapped other
work on this machine. Treat the wave times as workload observations.

| Library | Monotonic s | Waves | Requests | Wave p50 / p95 / p99, ms | Peak RSS, KiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Locked distribution `d54cbbe3df` | 600.063 | 5,876 | 23,504 | 13.713 / 18.006 / 18.940 | 378,320 |
| Experimental build `96842acb1d` | 600.039 | 5,877 | 23,508 | 13.132 / 17.859 / 18.858 | 377,712 |

The locked library SHA-256 was `72b50268165284d321ec0263b39fafa9551379e72558e443d4b4f1eeb4f4042c`.
The experimental library SHA-256 was `e3ed118271a6d2b5e77d98f456fda02a6f9d230830fefe51ee83b025c1961d37`.
A separate local build of the upstream source retained the distribution's
Git ID. The verifier rejected both custom builds for 24-hour qualification,
and rejected a mixed pair of macOS receipts in one inspection. The distributed
SDK keeps the upstream dependency. Both libraries produced byte-identical
direct scale reports for the two 10-million-delivery histories and matched
all 122 expected grades per SDK and MCP route.

Two further smoke reports covered 448 requests on a Debian 12 arm64 VM
and eight on a full-system emulated Debian x64 guest. Their pinned platform
bindings passed inspection. Both reports have `completed_24h: false`.
The arm64 VM passed 260 unit, 231 DuckDB, 17 reference, 35 comparison and
six Python worker tests, plus the TypeScript checks. The initial reference
run lacked the public metric specification. After including that file
from the same revision, all 17 tests passed. The isolated run used the
pinned Git objects and offline dependencies. It reproduced the 122 expected
grades on each local route, passed rollback and produced a byte-identical
SDK tarball to the macOS build.
Neither run qualifies the Ubuntu x64 target.

The [stable release check](../development/ax-db-a-soak.md#bind-a-stable-release-to-its-reports)
rejected a temporary stable version without matching native reports.
An isolated rehearsal exercised the receipt hashes, package checks and
42 positive and negative workflow cases with test data. Those fixtures
provide no duration evidence. The release candidate omits the stable-only
`native_duration_sha256` field.

### Local cancellation and recovery at fc65342

On 17 December 2026 UTC, revision `fc6534282b21f67bd1dff4b20540accc6ce67e77`
produced SDK SHA-256 `2c728bcd1ab3d0e4ff1aa3ed0ef2f556489f38c1942fab89668abcac71bfb23f`.
The lockfile stayed unchanged. Node.js 24.16.0 and 26.14.0 on macOS arm64
and Node.js 24.16.0 on Debian 12 arm64 produced identical tarballs with
SHA-256 `3dfaaf5f338e0eed8e18456af3a6e3c8b05272e7437bf590d4e44855dc1684a4`.

The previous local owner could receive an interrupt while preparing a
read and still submit the query. The new owner checks cancellation before
starting the prepared statement and after converting the rows. A second
request during cleanup receives `OWNER_BUSY`. Authorization failures remain
`ACCESS_DENIED`. The [lifecycle tests](../../products/ax-db-a/test/cli.test.mjs)
and [owner error tests](../../products/ax-db-a/test/runs.test.mjs) passed
50 consecutive focused runs. An independent check interrupted 50 active
reads on each of the distribution, experimental `96842acb1d` and experimental
`9a7eeabb9d` libraries. All 150 pending results closed, no late result was
returned, and the next query on the same connection succeeded every time.

Each macOS Node version passed 260 unit, 255 DuckDB, 59 optional AX BI,
17 reference and 35 comparison tests, six Python worker tests and the
TypeScript check. The Debian arm64 VM passed 260 unit, 231 DuckDB, 17
reference, 35 comparison and six Python tests, plus the TypeScript check
and upgrade rehearsal. The VM's reference command needed the repository's
public metric specification in addition to the SDK subtree. The Debian
arm64 smoke completed 572 requests in 15.03 s. A full-system emulated
Debian x64 guest completed eight requests in 4.13 s. Both reports passed
inspection with the pinned distributions and `completed_24h: false`.

#### SDK latency on the locked distribution

An exploratory comparison used `bf3a6d3` and `fc65342` in the same Node
24 process with one warm read-only connection per revision. It measured
uncached `analyzeRuns` and JSON row encoding for a single delivery per run,
four sequential partitions and the same limits as the overhead test.
Six fresh databases per size each supplied five warm-up and 40 timed pairs.
Connection opening order alternated across databases and query order
alternated within each one. The checks compared all statements, bindings,
raw rows and the encoded answer outside the timer. No spill was observed.

| Deliveries | bf3a6d3 p50 / p95 / p99 ms | fc65342 p50 / p95 / p99 ms | Median paired saving | Faster pairs |
| ---: | ---: | ---: | ---: | ---: |
| 1,000 | 11.221 / 12.099 / 13.559 | 11.029 / 11.864 / 13.710 | 1.75% | 178/240 |
| 100,000 | 25.214 / 30.032 / 39.897 | 24.979 / 29.056 / 36.968 | 0.92% | 158/240 |

Median saving is the average of the two central values after sorting
the 240 individual percentage savings. Small differences are sensitive to
scheduling. At 1,000 deliveries p99 increased by 0.15 ms. The native
engine was fixed throughout.

#### Cost of the SDK and the optional owner

The three full overhead runs on `fc65342` used the locked macOS distribution
with the same limits and measurement procedure as the first series. Runs
two and three overlapped the two duration smoke tests below. All 2,400
timed pairs matched. The five-file run-path SHA-256 was
`a559fc5a4a8b32b34f3f1cdcb3c2d71390b2a105d59106512d53508be3e13bf0`.

Each p95 pair below pools the 300 times per arm. Each range covers the
three individual p95 differences (SDK minus identical SQL). All times
are in milliseconds.

| Deliveries | Per run | Direct SQL / SDK | Direct change | Owner SQL / SDK | Owner change |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 100,000 | 1 | 26.377 / 26.681 | +0.033 to +1.141 | 28.475 / 28.756 | −0.865 to +0.534 |
| 100,000 | 4 | 19.636 / 19.650 | +0.042 to +0.144 | 21.581 / 21.686 | −0.221 to +0.330 |
| 1,000,000 | 1 | 114.405 / 114.673 | +0.328 to +0.443 | 116.887 / 117.192 | −0.077 to +0.913 |
| 1,000,000 | 4 | 71.675 / 71.864 | +0.251 to +0.331 | 74.319 / 73.833 | −0.928 to +0.004 |

Only the million single-delivery runs reached 100 ms at baseline p95.
All six eligible comparisons met 1.15×. The direct ratios ranged from
1.0029× to 1.0039× and the owner ratios from 0.9993× to 1.0077×.
The two historical owner misses above remain relevant. A separate scale
test used 16 partitions and 128 MiB. Direct and owner reads both returned
the expected 10 million and 2.5 million runs from 10 million deliveries.

#### Ten-minute recovery checks

The locked distribution and the separate `9a7eeabb9d` build ran the
mixed workload simultaneously on macOS arm64. Each wave included four
requests. The run times below use the monotonic clock. Latency measures
a whole wave and includes cached reads.

| Engine | Seconds | Waves | Requests | Wave p50 / p95 / p99 ms | Peak RSS KiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Locked distribution | 600.078 | 5,913 | 23,652 | 9.085 / 17.383 / 18.366 | 385,312 |
| Experimental fork | 600.054 | 5,914 | 23,656 | 8.847 / 17.334 / 18.235 | 377,776 |

Both runs closed without an unexpected failure. Each checked 60 rebuilds,
10 timeouts, 10 cancelled refreshes, 10 denied refreshes, 10 denied
replays and 80 analysis SQL reads. Each passed individual receipt
inspection with `completed_24h: false`. Only the locked distribution had
`pinned_engine: true`. Inspection rejected the two receipts together
because they used different libraries for one platform. The locked
receipt alone failed the native matrix check as expected.

### One-hour recovery trials at f597350

The packaged SDK and driver were unchanged. We ran the locked Node
distribution and an isolated `0dd0bbeb` build at the same time on macOS
arm64, using Node.js 24.16.0 and the direct host. Each wave timed four
requests, including two eligible for cached reads. The wave percentiles
exclude pacing and recovery probes. Elapsed time and gaps between wave
completions include both. Other workloads shared the machine.

| Library | Monotonic seconds | Requests | Wave p50 / p95 / p99 ms | Longest wave gap ms | Peak RSS KiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Locked distribution | 3,600.065 | 141,940 | 10.150 / 19.710 / 26.739 | 257.055 | 397,312 |
| Experimental `0dd0bbeb` | 3,600.096 | 141,936 | 9.937 / 18.924 / 26.165 | 262.198 | 400,768 |

Both processes shut down cleanly with unchanged manifests and zero
unexpected failures. Each completed 60 probes, 360 comparisons with
fresh rebuilds, 120 analysis sessions and 480 analysis SQL reads. All
60 expected timeouts, refresh cancellations, denied refreshes and denied
replays were accounted for in each run. Individual inspections passed.
The reports say `mode: "trial"` and `completed_24h: false`. The verifier
rejected a joint inspection of different libraries on the same platform
and rejected the single locked report for platform qualification.

Three earlier attempts on this laptop were interrupted by lid sleep.
The next wave arrived more than 215 seconds after its predecessor.
All three reports failed the 30-second continuity rule and were retained
separately. The table contains fresh runs only.

Two additional one-hour trials used isolated `9275775b` builds. The
macOS arm64 run completed 141,936 requests and 60 probes. The Debian
12 arm64 VM completed 139,012 requests and 61 probes, including one at
the one-hour boundary. Both passed inspection with zero unexpected
failures. The pair failed native platform qualification as expected.

At `3b7f50b` the supplemental [coverage checks](ax-db-a-agentic-m2.md#coverage-results-at-3b7f50b)
preserved SDK SHA-256
`2c728bcd1ab3d0e4ff1aa3ed0ef2f556489f38c1942fab89668abcac71bfb23f`.
The release-mode packaging rehearsal reproduced tarball SHA-256
`3dfaaf5f338e0eed8e18456af3a6e3c8b05272e7437bf590d4e44855dc1684a4`.
Node.js 24.16.0 and 26.14.0 each passed 261 unit, 260 DuckDB, 59 optional
owner, 36 comparison and 17 reference tests on macOS, plus TypeScript
checks. Six Python tests passed. The isolated `9275775b` builds passed
236 DuckDB tests without the optional owner on both macOS versions of
Node and on Node.js 24.16.0 in the Debian arm64 VM.

## Reproduce and complete qualification

For the current standalone checks, use Node.js 26 or later in
`products/ax-db-a`. Keep the older commits available for the rollback
and compatibility rehearsals. Reproduce the historical measurements
above using their recorded revisions and runtimes. Application owners
run their additional comparison workloads in their own checkouts.

```sh
npm ci --ignore-scripts --include=dev --include=optional
npm test
npm run test:types
npm run test:duckdb
npm run test:reference
for receipt in overhead-1.json overhead-2.json overhead-3.json
do
  node bench/overhead.mjs --full > "$receipt"
done
node bench/runs.mjs --full > scale.log
node bench/upgrade.mjs > upgrade.log
npm run --silent test:pack -- --output package
npm run --silent test:pack -- --release --output release-package
node bench/soak.mjs --seconds 600 --progress > duration.json 2> duration.log
node scripts/qualify-soak.mjs --inspect duration.json
```

Stable promotion now requires [4-hour native evidence](../development/ax-db-a-soak.md#run-a-candidate)
on macOS arm64, Ubuntu AMD64 and Windows x64 for the same frozen candidate. Repeat the optional owner
measurements under controlled load before using them for deployment decisions. Qualify production routing
and any native engine replacement separately.

Keep the [verified accuracy and detection results](ax-db-a-agentic-m2.md) and
[integration checks](ax-db-a-agentic-m3.md) with the platform reports. The local measurements alone
do not qualify this candidate for stable promotion.
