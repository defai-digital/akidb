# AkiDB-A verified analytics evaluation

**M2 Verified Analytics Preview.** Both the SDK and local MCP passed the
[preview evaluation and the separate confirmation](akidb-a-verified-preview.md).
Each route completed **160/168** answerable tasks with verified evidence
(95.24%) and handled **20/20** negative controls correctly in each run.
The eight incomplete series remain partial. The results apply to the
declared sales tasks and bounded-noise signals. The
[statistical references](../development/akidb-a-statistics.md#reproduce-the-checks)
and the [replay checks](akidb-a-verified-preview.md#evidence-and-replay)
cover the two M2 deliverables.

**The stable release decision remains open.** On the original 122 tasks
both routes returned all expected answers, including 15 missing-day
warnings. Only **93/108** answerable tasks completed with a verified
result (86.11%, below 90%). The separate noisy meter test missed its
detection targets. Both strict checks still fail.

## Check the completion target before a run

The frozen answers allow at most **93 verified completions**. The 90%
target requires **98 of 108**. In 15 answerable series the assessment
has a missing day and the expected status is `partial`. Changing a
response to `completed` would fail the independent grader. The 14
negative cases include three more expected partials and stay outside
the completion denominator.

Run `npm run --silent bench:verified -- --check-completion-limit` from
`products/akidb-a` to inspect the fixture digest and `completion_limit`
without opening DuckDB or calling a model. The calculation uses only
the frozen labels. It exits with status 1 for this fixture and reports
`attainable: false`. It does not run the SDK or MCP evaluation.
The full report includes the same limit alongside observed scores.
Each cohort's `partial` count describes observed statuses, regardless of
grading accuracy.

Keep this fixture and strict result for regression testing. The preview
uses a separately frozen set of more than 100 answerable tasks. Its
feasibility check runs before any SQL. Missing observations remain part
of the evaluation.

## Preview qualification protocol

The original sales fixture still requires 98 verified answers, although
its labels allow only 93. Preserve every task, missing observation, digest,
threshold and strict failure. Use a second, separately scored population
for the M2 preview as specified above. Never pool the two completion rates.

Freeze [the preview generator](../../products/akidb-a/bench/preview-fixtures.mjs),
its expected answers and this protocol in Git before either route or any
model sees the new workload. The first four bytes of the SHA-256 of
`AkiDB-A Verified Analytics Preview v1` give seed `0x43098335`.
The SHA-256 of the ordered version, seed, model, policy, tasks and SQL is
`87dd55218642e639a9d2e8d2c36a9bbf05f4493f7d7b3db1254c7cd44f919b73`.
Reject a different digest. The new 17,597 rows use disjoint periods and
include one wrong workspace, one excluded sale and one unrelated scenario
per task. The two workspaces differ only by case on a case-insensitive
column. Owner filters must match the exact bytes.

| Cohort | Tasks | Design |
| --- | ---: | --- |
| Change diagnosis | 72 | Orders, revenue and price per unit, 24 each. Cross independent and nested breakdowns with rotating dimension order, refunds, entering and exiting groups, volume and mix changes, and top 1 to 4. |
| Quality profile | 32 | Vary window length, missing days, null regions, support and frequency shifts over two or three dimensions. |
| Seasonal analysis | 64 | Daily or weekly, quiet, pulse, four-day shift or trend, eight repetitions per combination. Keep one missing first day per combination. |
| Negative controls | 20 | Denied scope, duplicate grain, absent or stale coverage, depth and query limits, zero or unauthorized ratios, a non-additive metric, empty or capped profiles. |

Use the same independent answer, plan, graph, numerical, scope and query
graders on SDK and local MCP. Run each task once per route with fresh
sessions, alternating route order. Precheck feasibility without opening a
database. Require at least **152 of 168** answerable tasks to complete
correctly with a verified result on **each** route. The eight gaps stay
in the denominator, so the ceiling is 160. Require at least 95% correct
negatives, all deterministic grades, matching read counts, 100% of
published query and numerical evidence and correct business answers.
A partial response can pass a grade but never counts as completed.

The detector uses 11 reference observations per phase with a one-dollar
MAD. Each 42-day assessment has uniform integer noise from −70 to 70 cents.
Pulses and shifts add or subtract 650 or 1,050 cents. A trend changes by
two cents per day. Require point precision of at least 85% and recall of
at least 80% overall and in each positive season, size and pattern stratum.
Report false-positive rates for null strata as well. These are identifiable
signals under bounded noise. Retain the independent weak meter injections
and Gaussian sensitivity results separately, including any failures.
This preview cannot establish general performance on noisy measurements.

For the B2 and B3 comparison, freeze the existing offline model, greedy
decoding, JSON stop, common prompt, four turns, token and tool budgets
from the [second local capture](akidb-a-local-comparison.md#follow-up-with-a-json-stop-condition).
Use fresh blinded IDs, alternate B2 and B3 order and record one attempt
per goal. Publish paired business-answer outcomes, including losses.
Keep model comparison separate from B4 evidence grading.

### Empty branches and prospective confirmation

The first preview at `6ebbda8` returned **183/188** correct answers on
each route. Both reached 155/168 completed verified answers and 20/20
correct negatives. Both failed the deterministic and evidence gates.
The strict process exited 1. Five nested diagnoses had correct numbers
and an additional `EMPTY_POPULATION` warning. Their filtered detail
queries returned no groups on one side. The [existing catalog reference](../../products/akidb-a/test/support/catalog-reference.py)
requires the warning in that case. The original answer generator missed
empty populations in these filtered queries.

For version 2 require the warning on each affected diagnosis. Preserve
the strict comparison, task IDs, SQL, expected numbers, statuses, seed
and denominators. The [freeze regression](../../products/akidb-a/test/verified-fixtures.test.mjs)
removes only those five warnings and checks the entire version 1 digest.
The corrected digest is
`beccb912f8e4f7b587ca07cde1c25bf22c495d9dac3f2c0373e7c2ab6027b087`.
This is a corrected grade on the same data. Keep the original run visible.

Before rerunning the preview, also pin a separate confirmation sample.
Use the identical task design, thresholds and corrected grader on
regenerated transactions, including every negative control. Use the
first 32 bits of SHA-256(`AkiDB-A Verified Analytics Preview confirmation`)
as seed `0x97e3fecf`, version `akidb-a-verified-preview-confirmation-v1`
and digest `213832e076ee39d50fa83b0d411be7ceded242acfc073376cb3af5dbec749e18`.
Run SDK and local MCP separately on this data. Report the confirmation
on its own and keep the blinded model comparison on the primary data.
A measured slope describes the sample. Its sign alone establishes
neither significance nor detection of an injected event.

## Reproduce

Run from `products/akidb-a` with the locked dependencies, Node.js 24 and
Python 3. The JSON reports contain the individual task timings, detection
denominators, missed dates, uncertainty intervals and simulation seeds.

```sh
npm run test:reference
npm run test:duckdb
npm run --silent bench:preview -- --check-completion-limit
npm run --silent bench:preview > preview.json
node --test bench/verified-replay.test.mjs
npm run --silent bench:verified > sales.json
npm run --silent bench:controls > meters.json
npm run --silent bench:calibration -- --full > calibration.json
npm run --silent bench:seasonal -- --full > sensitivity.json
```

The default sales command requires correct answers, evidence, read counts
and sales detection. The default meter command checks the structural
controls. The two additional checks below each produced a JSON report and
exited with code 1 on this checkout.

```sh
npm run --silent bench:verified -- --require-completion
npm run --silent bench:controls -- --require-detection
```

See the [SDK and replay contract](../development/akidb-a-statistics.md#trace-and-replay-a-published-analysis)
and [package guide](../../products/akidb-a/README.md) for the host grants,
MCP session lifetime and replay limitations. A result digest verifies
consistency with the recorded payload. To check the underlying source,
replay against freshly authorized immutable facts.

Before a current anomaly session publishes, the SDK also checks the
findings and warnings against a private digest created for that specific
authorization. A withheld result binds its reasons even when no series
was produced. The SDK retains no source buckets for this check. It
detects edits between evaluation and publication, including changing a
shift across a missing day or dropping a warning and recomputing the
public graph. The statistical reference tests still evaluate the scorer
itself. Replay requires a new grant and a new evaluation.

At `bf3a6d3` the runtime also checks the request, manifest, query identity
and result against the authorization that produced them. A complete and
internally consistent result from a different request cannot replace a
pending result. The [diagnosis tests](../../products/akidb-a/test/diagnosis-duckdb.test.mjs)
and [comparison tests](../../products/akidb-a/test/comparison-duckdb.test.mjs)
exercise changes to those inputs before publication.

## Frozen sales workflow

The sales fixture fixes the dataset, policies, requests, cohort labels,
answers and SQL together. The independent grader reconstructs the expected
query fingerprints and claim links, checks exact decimals, and uses absolute
bounds of 1e-12 for series scores and slopes. Mutating the answer and
rehashing it cannot by itself satisfy these checks.

| Input | Value |
| --- | --- |
| Sales seed | `0x51a7c0de` |
| Sales SHA-256 | `54562e266193434dfa0d96cb30ace9156232c4fe502a1a1cc2ed6e61e5b8f35d` |
| Model SHA-256 | `fcf6915994b4d48de1a390896b64c45b1d6c451ec541a36cb84358ff40a353ae` |
| Meter seed | `0xac9b40ef` |
| Meter SHA-256 | `05a0d19bc2d72f3b88f82066e86bc5e09bdcc1ba00fad6c56e3efa5ccee38417` |

One deterministic B4 run on Apple M5 Max, macOS arm64, Node.js 24.16.0,
DuckDB 2.0.0 and `@duckdb/node-api` 2.0.0-r.1 alternated route order
per task. Both routes shared one local read-only connection. Each task
started a new SDK runtime or MCP session with result reuse disabled.
Nearest-rank timings cover the start call through the terminal response,
including 5 ms polling on MCP. They exclude fixture creation, initialization,
grading and network transport. One sample per task measures a workload mix.

| Route | Correct | Full verified answers | Correct negative responses | p50 ms | p95 ms | p99 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| SDK | 122/122 | 93/108 | 14/14 | 7.224 | 14.460 | 15.182 |
| Local MCP handler | 122/122 | 93/108 | 14/14 | 10.706 | 16.460 | 21.165 |

The answerable cases cover 47 diagnostics, 44 series and 17 quality
profiles. Each partial series lacks one assessment day. The negative cases
include nine insufficient-data results, three expected partials, one denied
dimension and one invalid grain. MCP conceals a denied dimension as
`UNKNOWN_DIMENSION`. The report keeps that wire code and separately grades
the known policy denial.

Each route made 515 owner calls, including one failure, and verified 514
query evidence records. All 579 numerical records matched the frozen
answers, including 212 claims, 74 remainders, 38 quality windows, 35
dimension profiles, 46 series summaries, 46 method records, 72 point
alerts, 12 changes and 44 trends. Both routes found 72 true positives,
zero false positives, zero misses and 1,365 true negatives on the sales
series. These synthetic injections are conspicuous.

## Independent meter controls

All 13 structural checks passed, including independent Welch intervals
(absolute tolerance 2e-9), overlap rejection, low support, observation
coverage, budget limits and ratio residuals. Five series also test detection
on noisy observations. Each observed assessment slot counts once.

| Series | True positives | False positives | Misses | True negatives | False-positive rate |
| --- | ---: | ---: | ---: | ---: | ---: |
| Daily null | 0 | 0 | 0 | 48 | 0.00% |
| Weekly null | 0 | 6 | 0 | 40 | 13.04% |
| Daily weak spikes | 0 | 0 | 3 | 43 | 0.00% |
| Weekly shifts | 6 | 1 | 4 | 35 | 2.78% |
| Weekly mixed | 3 | 1 | 3 | 41 | 2.38% |
| Total | 9 | 8 | 10 | 207 | 3.72% |

Point precision was 52.94% and recall was 47.37%, below 85% and 80%.
Only one of three changes matched the exact onset and confirmation.
One reported change overlapped the injected window but started late.
All three weak daily spikes had absolute robust scores below 3.5. The
weekly null series has higher assessment dispersion than its baseline.
Keep the holdout fixed and use separate development data for any tuning.

### Can a single threshold meet both point goals?

Run `node bench/detection-limit.mjs` in `products/akidb-a` at `8814df1`.
It reconstructs the daily amounts in integer cents and uses the SDK's
seasonal MAD scores. Each candidate cutoff keeps tied absolute scores
together. The command exits with status 1 if the two goals are infeasible
with the display cap. The check leaves the detector, labels and budgets
unchanged.

There are 19 injected points among 234 eligible observations. Reaching 80% recall
requires at least 16 hits. With ten displayed dates per series, the
rankings contain at most 3/3 daily spikes, 6/10 weekly shifts and 4/6 mixed
events. This gives an optimistic ceiling of **13/19 (68.42%)**. Truncation
can also make a result incomplete. Even without the cap, finding at least
16 positives with a single shared threshold costs at least 48 false
positives. At 85% precision the maximum is three hits in either setting.
These bounds describe this fixture and these scores only.

The SDK and local MCP support an optional floor for a metric with an
independently known absolute measurement tolerance. The
[DuckDB regression](../../products/akidb-a/test/anomaly-duckdb.test.mjs)
uses a declared quarter-unit tolerance, three ordinary deviations at the
tolerance, three elevated readings and one low reading. The default reports
four hits and three false alerts. The policy reports all four hits and zero
false alerts. It also removes the spurious three-bucket shift. This verifies
the behavior for a declared tolerance in a constructed discrete-noise case.
The independent noisy meter gate keeps its original fixtures and defaults.
General high-noise precision and recall remain open.

With Node.js 24.16.0 and 26.14.0, the SDK and MCP again verified 93/108
answerable sales tasks. Both versions reproduced the meter counts above. Each route matched
all 122 expected grades and 120 supplemental day-coverage pairs.
Both strict gates still failed.

## Seasonal detection latency at bfee1d4

The SDK sorts each phase once and walks the two sides of its median to
select the median absolute deviation. The comparison uses the same
frozen arrays for the parent (`7ce1a55`) and candidate, alternating which
version runs first in each pair. The timer includes input validation
and detection in memory. It excludes SQL, transport and data preparation.

On macOS arm64 with an Apple M5 Max, each row pools four fresh processes.
Each process warmed up with 30 pairs and measured 100 pairs. Values in
microseconds are the median and nearest-rank p95 of the time per call in
each batch. Savings are the median of the 400 paired percentage changes.

| Node.js | History / assessment | Season | Calls per batch | Parent median / p95 (µs) | Candidate median / p95 (µs) | Saving | Faster pairs |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 24.16.0 | 84 / 48 | 7 | 48 | 15.621 / 19.993 | 11.500 / 12.397 | 26.19% | 398 |
| 24.16.0 | 1,820 / 5,460 | 7 | 2 | 805.729 / 854.667 | 645.875 / 695.438 | 20.02% | 399 |
| 24.16.0 | 9,300 / 9,300 | 31 | 1 | 2,592.625 / 2,873.416 | 2,093.542 / 2,246.167 | 19.05% | 399 |
| 26.14.0 | 84 / 48 | 7 | 48 | 17.419 / 24.786 | 11.367 / 17.630 | 27.00% | 390 |
| 26.14.0 | 1,820 / 5,460 | 7 | 2 | 766.188 / 1,034.708 | 619.208 / 881.417 | 19.63% | 396 |
| 26.14.0 | 9,300 / 9,300 | 31 | 1 | 2,527.729 / 2,849.417 | 2,097.771 / 2,252.000 | 17.51% | 397 |

Run from the repository root. The benchmark imports the two trusted
local revisions, checks result equality before timing and records both
source digests and all samples. Repeat with each Node.js version.

```sh
out=$(mktemp -d)
git archive --prefix=parent/ 7ce1a55 products/akidb-a/src | tar -xf - -C "$out"
git archive --prefix=candidate/ bfee1d4 products/akidb-a/src \
  products/akidb-a/bench/seasonal-latency.mjs | tar -xf - -C "$out"
for run in 1 2 3 4; do
  order=
  case "$run" in 2|3) order=--reverse ;; esac
  node "$out/candidate/products/akidb-a/bench/seasonal-latency.mjs" \
    --reference "$out/parent/products/akidb-a" $order > "$out/run-$run.json"
done
python3 - "$out" <<'PY'
import json
import sys
from pathlib import Path
from statistics import median

runs = [json.loads((Path(sys.argv[1]) / f"run-{i}.json").read_text()) for i in range(1, 5)]
assert [r["reverse"] for r in runs] == [False, True, True, False]
for key in ("node", "sha256", "arch", "platform", "columns"):
    assert all(r[key] == runs[0][key] for r in runs)
for group in zip(*(r["results"] for r in runs)):
    samples = [pair for result in group for pair in result["samples_ns"]]
    assert len(samples) == 400
    times = []
    for column in zip(*samples):
        times.extend([median(column) / 1000, sorted(column)[379] / 1000])
    saving = median(100 * (a - b) / a for a, b in samples)
    print(group[0]["history"], *(round(t, 3) for t in times),
          round(saving, 2), sum(b < a for a, b in samples))
PY
```

## Exact seasonal trend latency at dba0565

The [trend estimator](../../products/akidb-a/src/trend.mjs) now selects the
middle slopes in place. The 33 sampled values determine only the pivot.
The answer still uses every observed same-phase pair and both middle ranks
for even counts. After at most four passes' worth of partition work, a
large remaining range uses the previous cancellable merge.

We compared `152c715` with `dba0565` on the same Apple M5 Max running
macOS arm64. Other paced recovery trials shared the machine. For each
Node.js version, four fresh processes each ran eight warmup pairs and 40
measured pairs. The two arms took turns going first. We reversed the
initial order in processes two and three. Each saving is the median of
160 paired percentages. A positive number means a shorter time.

### In-memory estimation

The [estimator benchmark](../../products/akidb-a/bench/trend-latency.mjs)
includes pair generation, selection and cancellation checkpoints.
It checks each result against the parent outside the timer. The times
below are medians per call in microseconds. The weekly case has seven
phases and skips every 17th observation starting at index zero. Other
cases have one phase. The column for calls gives the batch size per arm.

| Series | Buckets | Slopes | Calls | Node 24.16.0 before / after (µs) | Saving | Node 26.14.0 before / after (µs) | Saving |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Daily | 24 | 276 | 128 | 3.827 / 3.850 | -0.64% | 3.688 / 3.736 | -0.78% |
| Daily | 128 | 8,128 | 8 | 217.490 / 41.185 | 79.45% | 233.294 / 52.253 | 76.38% |
| Daily | 181 | 16,290 | 4 | 614.146 / 198.823 | 66.57% | 617.609 / 208.860 | 65.13% |
| Daily | 182 | 16,471 | 4 | 800.839 / 142.198 | 82.00% | 809.625 / 144.427 | 81.93% |
| Daily | 365 | 66,430 | 2 | 3,707.854 / 839.969 | 77.33% | 3,645.250 / 848.490 | 76.70% |
| Daily | 995 | 494,515 | 1 | 40,981.729 / 6,860.896 | 83.08% | 38,741.750 / 6,905.417 | 82.21% |
| Weekly | 960 | 57,792 | 2 | 3,197.229 / 595.396 | 81.40% | 3,146.104 / 595.427 | 81.03% |
| Repeated | 995 | 494,515 | 1 | 26,988.500 / 2,965.938 | 89.04% | 25,797.959 / 2,934.000 | 88.65% |
| Linear | 995 | 494,515 | 1 | 18,890.708 / 2,839.875 | 84.60% | 16,784.813 / 2,773.542 | 83.17% |

The 24-bucket control still sorts directly. Its median increased by less
than 0.05 µs on both runtimes. The candidate was faster in 65 and 67 of
160 pairs respectively. For every other row it was faster in 160 of 160
pairs on each runtime. At 995 daily buckets, p95 fell from 42.773 to
8.251 ms on Node.js 24 and from 40.591 to 7.880 ms on Node.js 26.

### Full SDK analysis

The [session benchmark](../../products/akidb-a/bench/trend-session.mjs)
times `startAnalysis` through the terminal result for `discover_anomaly`.
Both versions share a warm read-only DuckDB connection using the locked
distribution, two threads, 128 MiB and no spill. Each call uses a fresh
runtime with caching disabled. The interval includes three authorization
calls, two SQL queries, trend calculation and result publication. Setup,
runtime creation, teardown and independent result checks are outside it.

| Node.js | Parent median / p95 ms | Candidate median / p95 ms | Paired saving | Faster pairs |
| --- | ---: | ---: | ---: | ---: |
| 24.16.0 | 54.573 / 58.136 | 16.721 / 20.298 | 69.13% | 160/160 |
| 26.14.0 | 49.285 / 52.188 | 16.716 / 18.992 | 66.09% | 160/160 |

A five-day baseline leaves 995 daily assessment buckets. All 1,000
decimal sums must match the generated amounts exactly. A paid sale from
a case-mismatched workspace and an unpaid sale stay out of the result.
The slope must match a separate full sort of 494,515 values. An additional
integer-cents check gave the rational median 117/76,000. This synthetic
example exercises the calendar limit. It gives no new detection score
and does not compare native engines.

Run from the repository root. The benchmark at `04f2311` contains the
`dba0565` SDK. Pin both archives because the session benchmark checks
that only the trend implementation differs. The parent archive supplies
JS source and metadata. Repeat on each Node.js version.

```sh
out=$(mktemp -d)
git archive --prefix=parent/ 152c715:products/akidb-a | tar -xf - -C "$out"
git archive --prefix=candidate/ 04f2311:products/akidb-a | tar -xf - -C "$out"
(cd "$out/candidate" && npm ci --ignore-scripts --include=dev --include=optional)
for n in 1 2 3 4; do
  order=
  case "$n" in 2|3) order=--reverse ;; esac
  for b in trend-latency trend-session; do
    node "$out/candidate/bench/$b.mjs" --reference "$out/parent" $order > "$out/$b-$n.json"
  done
done
```

Each sample lists parent nanoseconds first, independent of timing order.
The tables round decimal ties up. Pool `samples_ns` by shape and runtime. Take the median of
`100 * (parent - candidate) / parent` across pairs. For p95, take the
152nd smallest time for each arm independently.

## Recheck after the local cancellation fix

At `fc65342`, both routes repeated the 122 expected grades on three local
configurations. We tested the locked distribution on macOS arm64 and in
a Debian arm64 VM, and the experimental DuckDB `9a7eeabb9d` library in a
separate macOS installation. Each route made 515 owner calls, verified 514
query records and checked all 579 numerical records. All 14 negative cases
matched. The same 15 missing-day cases left verified completion at 93/108.
Each configuration passed 13 structural checks and recorded the same nine
true positives, eight false positives and ten misses on the meter fixture.
The two strict gates remain open. See the
[SDK and engine checks](akidb-a-agentic-m4.md#local-cancellation-and-recovery-at-fc65342).

## Matched day coverage experiment

This supplemental B4 experiment tests the effect of removing exactly one
assessment day. It has its own inputs and reports. Keep all 122 original
grades, the 93/108 completion result and the independent noisy meter controls
in the release assessment. Never pool the two experiments or use a complete
member of a pair to replace a partial answer in the original holdout.

The [fixture](../../products/akidb-a/bench/coverage-fixtures.mjs) has seed
`0x7a632d11` and SHA-256
`ea9cf4d36a8206be82a20ec0902791b643fef27b54bec1f06ac6210475681edf`.
The digest covers both sets of labels, the dataset definition, policy and
SQL seed. Freeze these inputs and the following rules before scoring.

- Evaluate 120 distinct 42-day goals twice per route. Keep the dates and goal
  fixed within each pair and grant a separate snapshot for each member.
  In the second dataset remove both authorized facts for one day. Retain a
  foreign workspace and an excluded sale on that day in both datasets.
- Cross daily and weekly seasonality with level, pulse, reversal, three-day
  shift and linear trend patterns. Cross two directions, two sizes and
  three omissions (first, interior or last day). Each reference phase has
  nine observations and a median absolute deviation of one dollar.
  Pulse and shift sizes are 6 and 12 dollars. Slopes are 1 and 2 cents a day.
  Rank within-phase slopes as exact rational numbers at their original
  calendar distances. Allow absolute error of 1e-12 on scores and slopes.
- Require a verified result for every complete series and a partial result
  with `MISSING_OBSERVATIONS` for every gap. Never count a partial result
  as a verified completion. The omissions remove 24 of 144 injected
  alerts and break eight of 24 runs of three consecutive high scores.
- Use the same independent evidence and business-answer graders on both
  SDK and local MCP. Alternate which member and which route runs first.
  Require two reads per task, both evidence records verified, all numerical
  records checked, and all 120 pairs correct on both routes. Retain the
  failure IDs, raw latencies and detection counts separately for each member.

The constructed signals are large relative to the reference dispersion.
This diagnostic cannot estimate performance on weak or noisy signals.

### Coverage results at 3b7f50b

The protocol and expected answers were committed at `a963a1d` before
the runner was exercised. From `products/akidb-a`, run
`node bench/verified-coverage.mjs > coverage.json`. Keep that supplemental
report separate from `bench:verified`. Each route checked all 120 pairs
against the frozen answers. The following counts are per route.

| Observations per goal | Correct result | Assessed days | Alerts | Confirmed changes | Query records | Numerical records |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 42 | 120 verified | 5,040 | 144 | 24 | 240 | 528 |
| 41 | 120 partial | 4,920 | 120 | 16 | 240 | 496 |

Each `partial` result correctly limits its claim to observed dates.
Detection accuracy covers those dates only. The catalog applies a
binary comparison to the workspace ID even on a `NOCASE` column.

SDK and MCP agreed across five local runs. On macOS arm64, Node.js
24.16.0 and 26.14.0 each used both the locked distribution and an isolated
`9275775b` build. A Debian 12 arm64 VM ran Node.js 24.16.0 with its own
build of the same fork. No result invented an observation from the
excluded or case-mismatched sales. All 24 linear trends retained their
direction. An independent SQLite aggregation and exact rational slope
calculation also agreed with the expected results for the 29,040 rows.

The original 122-task evaluation reproduced 93/108 full completions
and 14/14 negative grades on both routes. The noisy meter controls
again recorded nine hits, eight false alarms and ten misses. The new
experiment does not resolve either release gate.

## Sensitivity under Gaussian noise

The supplementary simulation used seed `0x6178c321`, design SHA-256
`3572c57cee11c38be7016d857601612de07084dd9b5b5c4f358ed7f6c5dd3055`.
Each cell has 1,000 independent series with 48 assessment slots. Null,
two opposite spikes, and two 4σ sustained shift variants share innovations.
Spike sizes and assessment scale are in units of baseline standard deviation.
The report includes 2,000 paired whole-series bootstrap resamples per cell.
The oracle uses the known phase means and assessment scale. Its null
false-positive rates ranged from 0.03% to 0.05%.

| Season | History per phase | Scale | Null FPR | Spike precision | 2σ recall | 4σ recall | 3-slot exact recall | 6-slot overlap recall |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 12 | 1 | 2.59% | 43.37% | 21.80% | 68.50% | 80.80% | 96.90% |
| 1 | 12 | 1.3 | 5.11% | 28.38% | 25.10% | 67.80% | 69.70% | 93.70% |
| 1 | 48 | 1 | 0.31% | 85.04% | 10.80% | 70.50% | 89.40% | 99.10% |
| 1 | 48 | 1.3 | 1.61% | 52.73% | 16.50% | 66.60% | 73.20% | 96.90% |
| 7 | 12 | 1 | 2.53% | 43.82% | 20.70% | 69.40% | 81.10% | 99.10% |
| 7 | 12 | 1.3 | 5.36% | 27.67% | 25.80% | 68.00% | 68.80% | 96.90% |
| 7 | 48 | 1 | 0.28% | 85.79% | 11.70% | 68.00% | 89.00% | 99.30% |
| 7 | 48 | 1.3 | 1.61% | 52.35% | 17.10% | 64.30% | 74.10% | 97.40% |

### Pooling equally noisy seasonal phases

The [reference-only comparison](../../products/akidb-a/bench/seasonal-robustness.mjs)
keeps each phase median and pools the absolute residuals from reference
buckets to estimate one scale. Both arms use the same point and shift
thresholds. The candidate falls back to the default detector when the
pooled scale is zero.

The design digest is
`d24c747895bab9f61a1c10fe1b31e740b0e3d20b32840e0afbbeee7f86708676`.
The development and confirmation seeds are `0x248ad71f` and `0x39d1b6c5`.
Each split uses 12,000 independent series across 12 cells. Each candidate
and baseline pair shares the same reference and assessment measurements.
The split covers common variance, unequal phase variance and integer
quantization, with and without an increase in assessment noise. In the
unequal cells, the injected changes are fixed in common reference units,
so their signal-to-noise ratios differ by phase. The unchanged Gaussian
diagnostic, sales fixtures and meter controls have separate results.

```sh
cd products/akidb-a
node bench/seasonal-robustness.mjs --pooling development --full > pooling-dev.json
node bench/seasonal-robustness.mjs --pooling confirmation --full > pooling-confirmation.json
```

Selected confirmation cells report the default detector followed by pooling.

| Profile | History per phase | Assessment scale | Null FPR | Point precision | Weak spike recall | Strong spike recall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Common scale | 12 | 1 | 2.60% → 0.55% | 43.82% → 78.70% | 21.1% → 15.5% | 72.2% → 79.1% |
| Common scale | 12 | 1.3 | 5.38% → 2.57% | 27.14% → 43.92% | 22.7% → 20.7% | 69.8% → 72.5% |
| Unequal scale | 12 | 1 | 2.39% → 3.49% | 46.91% → 38.97% | 6.4% → 26.7% | 90.7% → 72.1% |
| Quantized | 12 | 1 | 10.13% → 0.89% | 13.59% → 53.26% | 23.0% → 9.5% | 50.2% → 37.1% |
| Quantized | 48 | 1 | 2.37% → 0.00% | 13.89% → 100.00% | 4.7% → 0.1% | 12.8% → 6.5% |

At common scale with 12 reference buckets per phase, the paired 95%
bootstrap interval for the change in null FPR was −2.23 to −1.86
percentage points. With unequal scale it was +0.89 to +1.32 points.
Pooling found only 66 of 2,000 labeled spikes in the last quantized cell.
The improvement depends on the phase-scale assumption and the alert
prevalence. Keep pooling as a diagnostic comparator. The SDK continues
to use the per-phase detector, and the original meter gates remain open.

## Group comparison calibration

Two-sided Welch tests use a Bonferroni adjustment over the predeclared
family of pairs. Eight independent normal simulation conditions used
10,000 trials each with seeds 20261219 through 20261226. All seven
conditions with a true null met the prespecified rule that the upper 95%
Wilson bound on family-wise error must be at most 6% for nominal 5%.
The two-group alternative contains no true null.

| Design | Global null error | Partial null error | Family power under shift |
| --- | ---: | ---: | ---: |
| Balanced pair | 5.12% | N/A | 92.06% |
| Balanced | 4.14% | 2.18% | 92.81% |
| Unbalanced | 3.94% | 2.28% | 68.13% |
| Unequal variances | 3.47% | 1.97% | 7.26% |

The low power under unequal variances limits the conclusions available
from a non-significant test. These results assume independent units.

## Comparison scope and remaining limitations

The [M0 baseline](akidb-a-agentic-m0.md) defines the comparison groups.
The [offline handoff](akidb-a-verified-handoff.md) exports either the
122 original goals or the 188 preview goals without grading labels or
answer keys. Both local B4 routes pass the business-answer scorer on
each set. The native manifest, graph and numeric checks run independently.

The [offline model comparison](akidb-a-local-comparison.md) includes
matched B2 and B3 observations, token usage, owner reads, file I/O and
replayed answers. It leaves the 30% query reduction target against B3
open. The [M1 planner timings](akidb-a-agentic-m1.md)
cover a separate in-memory workload. This evaluation also leaves production
traffic, human document review and per-platform 24-hour stability open.
