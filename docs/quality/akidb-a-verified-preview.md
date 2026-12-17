# M2 Verified Analytics Preview results

On 17 December 2026 UTC the SDK and the local MCP handler each verified
**160 of 168** answerable sales tasks (95.24%) on the primary sample and
on a separate confirmation sample. The threshold was 152. Each route
handled **20 of 20** negative controls correctly in each sample. All
published query records and numerical findings passed verification.

This qualifies the [declared preview workload](akidb-a-agentic-m2.md#preview-qualification-protocol).
M2 here follows the 17 December Agentic Analytics Engine proposal,
version 2.0. We tested statistical verification (AA-06) and the evidence
graph and claim checks (AA-07) in the source checkout. The published
1.1.0-rc.1 package predates these sessions.

The preview uses local synthetic data with known coverage, explicit
permissions and bounded noise. The original missing-day and noisy meter
tests still miss their targets. No release, production traffic or
platform qualification follows from this result.

## What counted

The [evaluation protocol](akidb-a-agentic-m2.md) separates correctness from
full completion. A task receives full credit only when the answer,
evidence and scope are correct, the terminal status is `completed` and
the outcome is `verified`. A correct refusal or partial result can pass
the grader. It earns no completion credit. We never pool samples, routes
or runtime versions.

| Evaluation | Correct | Verified answerable | Correct negatives | Verified query records | Verified numerical records |
| --- | ---: | ---: | ---: | ---: | ---: |
| Original sales holdout | 122/122 | 93/108 | 14/14 | 514/514 | 579/579 |
| First preview run | 183/188 | 155/168 | 20/20 | 844/880 | 1,005/1,031 |
| Corrected primary | 188/188 | 160/168 | 20/20 | 880/880 | 1,031/1,031 |
| Prospective confirmation | 188/188 | 160/168 | 20/20 | 880/880 | 1,030/1,030 |

Each row reports the result of **one route**. Both routes returned the
same counts on Node.js 24.16.0 and 26.14.0. The engine was locked DuckDB
2.0.0 with Node API 2.0.0-r.1 on macOS arm64. The validated SDK at
`7e7ee48` has SHA-256
`5f04fd14ed02c8288bd45772031b339b11f43f5e3d3fb978b576152051a7983a`.
These runs use the pinned dependency. They do not measure a fork speedup.

The original fixture requires 98 verified completions and permits only
93. All 15 missing-day cases still return partial results. The
[original strict check](akidb-a-agentic-m2.md#check-the-completion-target-before-a-run)
exits 1. No case was removed or relabeled.

### Why the first run failed

Commit `1ad18c5` froze the new tasks and `6ebbda8` ran them. Five
diagnoses returned the right numbers and a warning the key omitted.
Both overall windows contained sales, but a queried parent had no rows
in one window. This affected `preview-3`, `preview-5`, `preview-11`,
`preview-29` and `preview-35`. The initial strict run exited 1.

Commit `5af892e` corrected the reference calculation and pinned a fresh
confirmation sample before the next runs. The
[freeze test](../../products/akidb-a/test/verified-fixtures.test.mjs)
reconstructs the original digest by undoing only the five additional
`EMPTY_POPULATION` warnings and restoring the version. No detector
threshold, query behavior or acceptance threshold changed. The primary
result is a regrade of the original 17,597 rows. The confirmation uses
17,685 fresh rows from the same design. It independently requires the
warning on tasks 5, 11, 17, 23 and 47.

### Incomplete tasks and controls

The eight answerable series missing the first assessment day are
`preview-105`, `preview-113`, `preview-121`, `preview-129`, `preview-137`,
`preview-145`, `preview-153` and `preview-161`.
All eight stay in the denominator. The 20 controls contribute six
partials for depth, query and profile limits, ten `insufficient_data`
results, two permission rejections and two duplicate-grain failures.
MCP hides the two unauthorized dimensions with `UNKNOWN_DIMENSION`.
The grader preserves that wire code and checks each name against the
registered model and restricted grant before mapping it to `ACCESS_DENIED`.

## Evidence and replay

Each preview route made 882 owner reads, including two failed grain
checks. The other 880 produced evidence. The primary numerical records
comprise 466 contributions, 109 remainders, 70 quality windows, 82
dimension profiles, 64 series summaries, 64 methods, 96 point alerts,
16 confirmed shifts and 64 trends. The confirmation has one fewer
contribution. The [independent reference](../../products/akidb-a/test/support/preview-reference.py)
loads the scoped synthetic sales in SQLite, keeps decimal amounts as text
and uses rational arithmetic for contribution effects, distribution
distances and pairwise slopes. Python 3.12.13 and 3.13.18 agreed.

The [retention check](../../products/akidb-a/bench/verified-replay.test.mjs)
uses the SDK and the MCP stdio server over in-process streams. It grades
the original and replayed business answers and checks new identifiers,
lineage, graph equality and stable plan, query and result fingerprints.
These supplemental reads occur outside the timed evaluation.

| Sample, per route | Replayed sessions | Fresh fact reads | Graph nodes across both runs | Evidence lookups | Extra reads for metadata |
| --- | ---: | ---: | ---: | ---: | ---: |
| Original | 120 | 514 | 860 | 1,028 | 0 |
| Primary | 184 | 880 | 1,640 | 1,760 | 0 |
| Confirmation | 184 | 880 | 1,638 | 1,760 | 0 |

Both preview samples published 170 completed and 14 partial sessions.
Rejections and failures supplied no replayable results. Separate
[fault tests](../../products/akidb-a/test/replay-duckdb.test.mjs)
cover failed rollups, capacity recovery, revocation and changed data
within the observed half of an unfinished comparison. Replay preserves
the original stopping point and rechecks permissions. A changed measured
input fails before publication.

### Group comparison over MCP stdio

A separate [spawned-server test](../../products/akidb-a/test/mcp-duckdb.test.mjs)
compares three independent groups of three units with means of 2, 4.5
and 12. With `top_k` set to one, a single owner read still supplies all
three Welch contrasts. For control minus pilot, Bonferroni adjustment
raises the two-sided p-value from 0.03759 to 0.11277. The simultaneous
95% interval includes zero. The other two contrasts remain significant.
Replay preserves the full family and rejects an evidence ID from the
original session. This check is outside the 188-task completion count.

## Detection by season and signal size

Both samples produced the counts below on each route. Each row gives the
counts **for one season length**. The daily and weekly cohorts use the
same number of series and eligible points. The detector found every
labeled point, with zero false positives and zero false negatives.
Each positive stratum reached 100% precision and recall against targets
of 85% and 80%. Precision and recall are undefined for quiet and trend
rows, which have no positive labels or predictions.

| Pattern | Series per season | Positive days | Negative days | Seasonal hits, daily / weekly | Pooled hits, daily / weekly | FPR for both methods |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Quiet | 8 | 0 | 335 | 0 / 0 | 0 / 0 | 0% |
| Trend | 8 | 0 | 335 | 0 / 0 | 0 / 0 | 0% |
| Pulse, USD 6.50 | 4 | 8 | 159 | 8 / 8 | 8 / 0 | 0% |
| Pulse, USD 10.50 | 4 | 8 | 160 | 8 / 8 | 8 / 0 | 0% |
| Four-day shift, USD 6.50 | 4 | 16 | 151 | 16 / 16 | 16 / 0 | 0% |
| Four-day shift, USD 10.50 | 4 | 16 | 152 | 16 / 16 | 16 / 0 | 0% |

Across both seasons each sample has 96 positive and 2,584 negative days.
The descriptive comparator pools all reference days into one median
and MAD, keeping the 3.5 threshold, ten-point cap and earliest-date tie
break. It detects all 48 daily signals and misses all 48 weekly ones.
Pooling is a diagnostic comparison added after the freeze. It has no
effect on qualification. Trend direction describes the sample and
carries no significance claim.

The smallest injected deviation after noise is USD 5.80 against a phase MAD
of USD 1.00. These signals are deliberately distinguishable. On the
original noisy meters the SDK found 9 positives, missed 10 and raised
8 false alarms across 215 negatives. Precision was 52.94%, recall 47.37%
and FPR 3.72%. The strict meter command still exits 1. The
[Gaussian sensitivity and calibration report](akidb-a-agentic-m2.md#group-comparison-calibration)
retains the weaker conditions. In the separate 80,000 Welch and
Bonferroni simulations, the largest upper 95% Wilson bound for family-wise
error was 5.57% across the four global-null conditions. It was 2.59%
across the three partial-null conditions with three unchanged pairs each.
Both met the prespecified 6% upper limit for nominal 5% error. The shifted
two-group case has no true null and contributes only to power and coverage.

## Local timing

Each row covers 188 terminal responses per route. Times are monotonic
milliseconds with nearest-rank percentiles. One shared local read-only
connection ran one task at a time, alternating routes, with result
caching disabled. MCP includes tool calls and polling. Initialization,
fixture creation and grading are outside these percentiles. Other local
work was active, so these timings describe these runs only.

| Sample | Node.js | SDK p50 / p95 / p99 | Local MCP handler p50 / p95 / p99 |
| --- | --- | ---: | ---: |
| Primary | 24.16.0 | 12.825 / 23.330 / 34.534 | 15.712 / 26.484 / 30.191 |
| Primary | 26.14.0 | 17.437 / 30.583 / 34.093 | 20.650 / 32.398 / 38.068 |
| Confirmation | 24.16.0 | 15.799 / 28.152 / 32.923 | 16.488 / 34.784 / 38.617 |
| Confirmation | 26.14.0 | 17.689 / 32.496 / 36.544 | 20.849 / 33.785 / 38.874 |

## Reproduce the qualification

The clean macOS checkout at `81c8a20` passed 270 unit, 256 native,
18 reference, 37 capture and six worker tests (587 total, none skipped)
on each Node.js version. Type checks, the packed install, all four
analysis examples and the two additional replay tests also passed.
Both package builds produced SHA-256
`b1edc9da2c58a73a8c49736298ac5499da6c0c328c71f7731082b0b0fef3332e`.

A Linux arm64 virtual machine ran the primary sample at the same
commit with Node.js 24.16.0, Python 3.11.2 and the pinned engine.
Both routes matched the macOS grades after removing timing fields.
The unit suite, type checks, nine statistical reference tests, 153
selected native checks and the two replay tests passed there. These
jobs overlap. This was a functional check on a virtual machine.

Use AkiDB commit `81c8a20`. The upgrade and B3 checks also need the
history of the AkiDB repository tag `v2.5.0` (commit `55d87e4`).
The SDK and capture sources match AkiDB commit `7e7ee48`. The loaded
DuckDB 2.0.0 library reported native source ID `d54cbbe3df`.
Run the following from `products/akidb-a` with Node.js 24 or
26 and Python 3.13. The reference checks and local replay need no model.
The original strict commands and full simulation flags are
[listed separately](akidb-a-agentic-m2.md#reproduce).

```sh
npm ci --ignore-scripts --include=dev --include=optional
node --no-addons bench/verified.mjs --preview --check-completion-limit
npm run --silent bench:preview > preview.json
node --test bench/verified-replay.test.mjs
npm test
npm run test:types
npm run test:reference
npm run test:duckdb
node --test bench/capture/*.test.mjs
python3 -B bench/capture/test_generate.py
npm run test:pack
```

For the confirmation only, extract a second copy. In that copy select
the [previously pinned seed, version and digest](akidb-a-agentic-m2.md#empty-branches-and-prospective-confirmation).
The grading rules and task design stay identical. The CLI recomputes
the full digest before opening DuckDB. Never derive the expected digest
from the run being evaluated.

```sh
set -eu
out=$(mktemp -d)
git -C ../.. archive --format=tar --output="$out/source.tar" HEAD:products/akidb-a
tar -xf "$out/source.tar" -C "$out"
(
  cd "$out"
  python3 -B - <<'PY'
from pathlib import Path
primary = 'akidb-a-verified-preview-v2'
confirmation = 'akidb-a-verified-preview-confirmation-v1'
replacements = {
    'preview-fixtures.mjs': ('0x43098335', '0x97e3fecf'),
    'verified-grader.mjs': (
        'beccb912f8e4f7b587ca07cde1c25bf22c495d9dac3f2c0373e7c2ab6027b087',
        '213832e076ee39d50fa83b0d411be7ceded242acfc073376cb3af5dbec749e18',
    ),
}
for name, (old, new) in replacements.items():
    path = Path('bench', name)
    text = path.read_text()
    if text.count(primary) != 1 or text.count(old) != 1:
        raise SystemExit('Unexpected source version')
    path.write_text(text.replace(primary, confirmation).replace(old, new))
PY
  npm ci --ignore-scripts --include=dev --include=optional
  node --no-addons bench/verified.mjs --preview --check-completion-limit
  node bench/verified.mjs --preview > confirmation.json
  node --test --test-name-pattern=confirmation bench/verified-replay.test.mjs
)
printf 'Confirmation report in %s/confirmation.json\n' "$out"
```

The primary and confirmation SQL SHA-256 values are
`acce519c741d29c7787baa8a4b8384ea9570966c00caeb79b9808800988ad43a`
and `264b90af8748f0e9601d870b3e8799763267c8b6bb4d60d29c5343939e4b4d75`.
The JSON reports include each task's elapsed time and read count.
Removing timing fields gives identical results across the two Node
versions for each sample. To compare those results, use
`jq -ecS '.routes | map_values(del(.wall_clock))' preview.json` and the
same filter on the confirmation report. Compare each sample only with
its own rerun.

## Blinded model comparison

Use the [capture and replay procedure](akidb-a-verified-handoff.md#capture-and-replay-with-a-local-model)
on the primary sample only. The deterministic planner matched 188/188
business answers on each route. The same local model matched 9/188 with
bounded SQL tools (B2) and 3/188 with the release candidate tools (B3).
All correct model answers were negative controls. The
[paired results](akidb-a-local-comparison.md#verified-analytics-preview)
retain a B3 timeout during host sleep and report queries, latency,
tokens, scans and replay separately. No diagnosis was correct and
within budget on both sides of either comparison, so the 30% query
reduction target against B3 remains open.
