# AkiDB-A statistics for host applications

Use the five [version 1 functions](../../products/akidb-a/statistics.d.mts)
for small, authorized arrays. The host selects a complete population, checks
access, and carries the source snapshot, units and selection criteria into
the report. Keep large scans and aggregations in DuckDB. These synchronous
operators have no database connection, access policy or random sampling.

Pass dense arrays with explicit `null` for missing measurements. For series,
correlation and group comparisons, use finite JavaScript numbers with absolute
value at most `Number.MAX_SAFE_INTEGER`. Sums retain small terms in
[separate partial sums](https://docs.python.org/3/library/math.html#math.fsum).
Results use binary floating point. Derived totals beyond the safe integer
range may round. Overflow in a ratio, relative change or anomaly score
throws `AnalysisError` with code `INVALID_RESULT`. The same error applies
when halving a median's middle pair would lose subnormal precision.
Keep [exact run metrics](akidb-a-runs.md) in their original decimal strings
when exactness matters. `explainChange` accepts decimal strings directly.

Period and Welch differences retain small terms until the subtraction.
Two displayed means can therefore be equal while the reported difference
is nonzero. For example, adding the same offset of 2⁵² to the samples
`[0, 0, 1]` and `[0, 1, 1]` preserves a period change of about one third.
Relative change uses the displayed baseline. If multiplication would lose
bits in a subnormal ratio, the difference falls back to subtracting the
two quotients. Results near the floating-point limits may lose precision.

Each input array allows up to 10,000 entries unless a narrower limit applies.
Invalid input throws `AnalysisError`. Inspect `warnings`, null estimates and
the reported sample counts before using a result.

## Compare periods

```js
import { comparePeriods } from 'akidb-a';

const report = comparePeriods({
  start: '2024-11-02', end_exclusive: '2024-11-04',
  timezone: 'America/New_York', bucket: 'day', window: 2,
  aggregation: 'ratio_of_sums',
  observations: [
    { at: '2024-11-02T12:00:00Z', numerator: 1, denominator: 1 },
    { at: '2024-11-03T01:30:00-04:00', numerator: 1, denominator: 4 },
    { at: '2024-11-03T01:30:00-05:00', numerator: 0, denominator: 5 },
  ],
});
console.log(report.rows[1].moving_average); // 0.2 from (1 + 1) / (1 + 9)
```

Supply ISO dates in UTC or an IANA region such as `America/New_York`.
The local start is inclusive and the end exclusive. Both dates must be the
first of the month for `bucket: 'month'`. Each `at` must be an instant with
seconds, optional fractional seconds up to nine digits, and `Z` or a known
numeric offset. Out-of-range instants fail the request. Daylight saving can
repeat a wall time at two distinct instants. Repeated **instants** require
`duplicates: 'include'` and count toward `repeated`.

- Each of up to 10,000 chronological buckets reports its valid `n` and
  omitted `missing`. A null component omits the whole ratio observation.
  Empty intervals and zero divisors yield `null`.
- `lag` defaults to one bucket. Choose a positive lag up to 10,000 or
  `'year'` for the same civil date a year earlier. February 29 has no
  counterpart the prior year. `relative_change` is the difference divided by
  the previous value. Zero or missing baselines give a null fraction.
- `window` defaults to three and permits 1–366 consecutive valid buckets,
  including the current bucket. A gap restarts the window. For `sum` and
  `mean` pass `{ at, value }`. Their trailing averages weight buckets equally.
  Ratios pool raw components across the window. Record the host's time zone
  database version for reproducibility across rule updates.

## Flag anomalies and sustained changes

```js
import { detectAnomalies } from 'akidb-a';

const result = detectAnomalies({
  baseline: [9, 10, 11, 9, 10, 11, 10], values: [10, 18, 18, 18, null],
});
console.log(result.changes); // [{ start: 1, confirmed_at: 3, direction: 'up' }]
```

Use equally spaced values immediately following a fixed historical baseline.
Keep gaps as `null` in both arrays. A `season_length` of seven compares each
day to its own weekday. The default is one and the maximum is 366. Each
phase needs five valid historical observations. Sparse phases skip scoring.

The [modified z score](https://www.itl.nist.gov/div898/handbook/eda/section3/eda35h.htm)
scales the difference from a phase median by 0.67448975 divided by that
phase's median absolute deviation (MAD). A point must exceed the absolute
score `threshold` (3.5) and `minimum_deviation` in original units (0).
With zero MAD only the absolute floor applies. The score stays null and
`ZERO_MAD` warns the caller. Set a meaningful floor for discrete sensors.

A shift uses `shift_threshold` (2) with the same floor. The first
`change_window` (3, allowed 2–366) consecutive deviations in one direction
confirm a run. A gap breaks it. Indexes start at zero in `values`.
Calibration depends on noise and seasonality. This rule supplies alerts
and an estimated start, without a probability or an exact change date.

### Pooled seasonal prediction

For independent readings with approximately Gaussian noise of the same
variance in every phase, opt into `seasonal_pooled_t`. Use only clean,
representative history. A changing noise level, strong serial dependence
or historical spikes can invalidate the calibration. Keep the default
`seasonal_mad` for separate robust phase scales. The `discover_anomaly`
session continues to use MAD.

```js
const prediction = detectAnomalies({
  method: 'seasonal_pooled_t', season_length: 2,
  baseline: [1, 100, 2, 102, 3, 104, 4, 106, 5, 108],
  values: [18, 104, null, 88], point_alpha: 0.0027,
});
console.log(prediction.anomalies.map(point => point.index)); // [0, 3]
```

The pooled method subtracts each eligible phase's own mean. It divides the
sum of squared residuals by `degrees_of_freedom` (the sum of `n - 1` over
eligible phases) and takes the square root to obtain `pooled_sd`. A new
reading is scored by dividing its signed difference from the phase mean
by `prediction_scale = pooled_sd * sqrt(1 + 1/n)`. The two-sided Student t
cutoff is returned as `threshold`. Set `point_alpha` between 0.0001 and 0.5
(default 0.0027) to control the nominal false alarm probability per reading.
The rate applies to one reading and excludes any correction for testing
multiple readings. Supplying a manual point threshold for this method is
an error. The shift rule and the strict absolute floor still apply.

A phase with fewer than five readings contributes no residuals. With no
eligible phase the scale and threshold are null. If all eligible phases
are constant, `ZERO_POOLED_VARIANCE` signals that only the absolute floor
can be used and scores are null. See the [held-out evaluation](../quality/akidb-a-noise-evaluation.md)
for measured precision, recall and shift timing.

### Profile and assess an authorized series

![Analysis session. The host authorizes one snapshot. A population gate can withhold findings when a calendar bucket is missing or undersized. diagnose_change reconciles an additive or allowed ratio change. discover_anomaly scores a UTC series with seasonal MAD. series.trend is a bounded Theil–Sen slope. The claim graph cites the authorized queries. Replay reads the retained snapshot again.](../images/analysis-workflow.svg)

The SDK `discover_anomaly` goal uses the fixed historical detector and
reads one registered `count`, `sum` or `ratio_of_sums` on a UTC day or month
dimension. `baseline_period` must end at `period.start`. The complete request
spans at most 1,000 buckets. The snapshot coverage must certify both windows
and its observation date must reach the end of the assessment period.

The catalog returns exact bucket values. The planner inserts nulls for missing
buckets before assigning seasonal phases. Every assessed phase needs five
valid historical readings. The planner preserves observed values as decimal
strings and refuses values that lose precision when converted for the detector.
The session's `series.method` records the version, point and shift thresholds,
confirmation window, minimum deviation and sample floor. Each phase reports
both observed sample counts, even when there are no findings.
The series report supplies coverage counts and evidence IDs. `top_k` bounds
each finding list while the assessment counts cover the entire series.

Hosts can set `anomaly_minimum_deviations: { energy: 0.25 }` on the SDK host
to apply a calibrated 0.25-unit floor to the registered `energy` metric.
The floor uses the metric's units and the operator's binary64 arithmetic.
A point and each bucket of a sustained shift must exceed this absolute
deviation as well as the usual score threshold. For a zero-MAD phase, the
absolute floor supplies the decision rule and the score remains null.
Calibrate the floor from an independently known measurement tolerance or
from separate development observations. A larger floor also excludes
real changes below that level. Omitted metrics use a floor of zero.
The caller's goal cannot set the floor. The resolved request and
`series.method.minimum_deviation` record the selected value. Evidence
lookup and replay require the same effective floor.

With at least five valid readings per phase in both periods, the report
also includes `series.trend`. The `seasonal_theil_sen` operator (version 1)
takes the median of the slopes of all same-phase pairs in the assessment.
It divides each difference by the calendar distance in days or months.
Missing buckets keep their positions. The first bucket of the baseline has
phase zero. The report gives the observed endpoints, sample count per phase
and total pair count. It omits the estimate if any phase is too short.

The slope uses binary64 arithmetic and has no random seed. A positive or
negative slope describes direction. It does not test statistical significance
or adjust for serial correlation. For `p` pairs the operator uses `O(p)`
storage. At the calendar limit the pair buffer holds fewer than 500,000
doubles. The operator sorts up to 512 slopes directly. For larger inputs
it partitions the buffer around a pivot chosen from 33 evenly spaced
values. The sample guides the search. Exact counts on each side of the
pivot determine which values can be discarded. With an even pair count
the operator keeps both middle ranks and halves each slope before adding.

Partitioning stops after at most `4p` visits. If the remaining range still
exceeds 16,384 slopes, the operator sorts bounded runs and merges only
through the required ranks. Otherwise it sorts the remaining range in
place. It checks for cancellation between batches, including every 16,384
partition visits and every 2,048 merge steps.

## Check data quality before interpreting a change

The `profile_quality` goal compares adjacent, covered UTC dates or whole
calendar months. Use the same 1,000-bucket limit and an unfiltered count
metric over the registered fact grain. Try `npm run example:quality` in
`products/akidb-a`. The host must allow each profiled dimension for both
grouping and profiling. Host row restrictions apply to every read.

Two count queries measure the two populations, including how many calendar
buckets have no records. A gap can also represent inactivity. An empty period
prevents a distribution comparison. Incomplete coverage or an observation
time before the assessment closed prevents even the first query. Duplicate
fact keys fail the catalog grain check. A profile must reconcile to its
period's independently measured population before publication.

For each approved dimension, the planner compares complete frequency tables
and reports the missing count, distinct non-null count and total variation
distance. Version 1 uses half the sum of absolute differences between the
two proportions for every key in the union, including NULL. It returns a
reduced integer fraction. Zero means identical frequencies after normalization,
one means disjoint support. The calculation uses integer arithmetic in linear
time and space in the number of groups, with no rounding or sampling.
Profile keys and ranges stay internal.

The planner issues at most two additional reads per requested dimension.
A profile that exceeds the row limit is skipped with a warning. If an entire
pair cannot fit the remaining query budget, the planner stops with a partial
report. Only complete pairs contribute evidence. Usage counts every attempted
query, including any failed half of a pair. Each evidence item identifies
its window and dimension.

### Require a minimum population

The host can make population checks a prerequisite for `diagnose_change`
and `discover_anomaly`. Configure the expected density of this dataset
before accepting goals. A sparse event stream may have genuine quiet days.

```js
const host = {
  authorize,
  population_gate: { metric: 'orders', time_dimension: 'day', minimum_per_bucket: 5 },
};
```

Use an unfiltered authorized `count` metric and an authorized UTC day or
month bucket on the registered time field. Both periods must align to the
calendar and total at most 1,000 buckets. Diagnosis may skip time between
the periods. The gate counts the population visible under the same row
policy. It cannot establish completeness of the source system or of each
filtered measure or subgroup.

Reserve at least four queries for the population pair and the analysis
pair. Additional reads for fact fallback also consume the budget. The
gate's two `catalog_population` evidence IDs are separate from the metric
evidence. Each window reports exact row count, missing buckets and observed
buckets below the floor. If either window has a gap or a low count,
execution stops with `INSUFFICIENT_POPULATION` and no findings. An
uncertified window or stale snapshot stops execution before the counts.
Omit the host setting to preserve the ordinary analysis budget and
coverage checks. The general `profile_quality` goal remains available
independently to investigate gaps.

## Reconcile additive change

```js
import { explainChange } from 'akidb-a';

const result = explainChange({
  aggregation: 'sum', scale: 2, dimensions: ['agent_id', 'model_id'],
  before_total: '12.50', after_total: '13.25',
  rows: [
    { key: ['cedar', 'A'], before: '10.00', after: '11.25' },
    { key: ['cedar', null], before: '2.50', after: '2.00' },
  ],
});
console.log(result.contributions.map(c => c.difference)); // ['1.25', '-0.50']
```

Supply mutually exclusive cells at a single grain in the same units across
both periods. Independent totals must reconcile exactly on both sides or
the operation throws `INCOMPLETE_SOURCE`. Dimension tuples must be unique
and align with one to eight dimensions. Use zero for known absence and
preserve true missing keys as `null`. The JSON-encoded key tuples have a
combined 4 MiB UTF-8 limit.

Counts are nonnegative integer strings. Sums have a fixed scale of 0–38,
default zero, with up to 38 digits after scaling to integer units. Excess
fractional precision fails. A ratio, distinct count with overlapping sets,
or average requires a separate decomposition. The result describes
observed association. Reconciliation alone cannot establish causation
or prove the host supplied disjoint populations.

## Reconcile a ratio-of-sums change

An authorized `diagnose_change` session can use `symmetric_ratio_change`
version 1 for a registered `ratio_of_sums`. With period totals `N0`, `N1`,
`D0` and `D1`, group `i` contributes
`(ΔNᵢ × (D0 + D1) − ΔDᵢ × (N0 + N1)) / (2 × D0 × D1)`.
The numerator and denominator sums must each match their independently
queried period total. An absent group contributes zero components on that
side. A present group with an undefined component makes its dimension
unavailable. A covered period with a nonpositive total denominator yields
insufficient data.

The operator uses exact integer arithmetic. It rounds the total to eight
decimal places using half-even rounding, then assigns one quantum of display
correction each to the groups with the largest residuals in the required
direction, with stable key ordering for ties. The full displayed breakdown sums to the
displayed total. If `top_k` cuts a ranking, the corresponding
`result.remainders` entry carries its omitted group count and the exact
sum of the omitted displayed deltas, including zero. The planner computes
the omitted share from the combined unrounded contribution and converts it
to binary64 once. A zero **exact** total leaves shares null. Sorting
and balancing take `O(n log n)` time and `O(n)` space in the number of groups,
up to 10,000 cells and 4 MiB of group keys per dimension.

## Follow an ordered change drill-down

A `diagnose_change` session breaks down the same authorized total
independently for each dimension by default. Set `drill_down: true` to
follow one conditional path through `allowed_dimensions` in their supplied
order. With a registered model and a host that allow `region`, `channel` and
`product`, a diagnosis can request the following settings.

```js
const handle = await startAnalysis(model, {
  ...goal,
  drill_down: true,
  allowed_dimensions: ['region', 'channel', 'product'],
  budget: { ...goal.budget, max_depth: 3, max_queries: 8, top_k: 3 },
}, host);
const session = await handle.result;
```

The first level groups the full authorized population by region. The
planner ranks groups by the absolute value of their unrounded contribution.
For equal magnitudes in a ratio drill-down, a visible contribution precedes
one rounded to zero. The usual key order resolves any remaining tie.
It uses the leading displayed group to filter the next pair of queries, then
groups those rows by channel. Each deeper level retains every selected
ancestor filter. The host authorizes each planned read, including the group
and filters, against the same snapshot and row policy. An authorization or
source consistency failure prevents publication.

Deeper claims include the ancestor keys in `group` and reference the
parent through `parent_claim_id`. Their `total_delta` is the signed
displayed `delta` of that parent. Each `contribution_share` divides the
unrounded contribution by the signed unrounded total at its level. Shares
can be negative or exceed one when changes offset. An exact zero local total
yields null shares. A `ratio_of_sums` drill-down requires the trusted ratio
opt-in. Every level uses the original full-period numerator and denominator
weights, and display rounding is balanced to the displayed parent delta.

`top_k` limits the displayed groups at each level. Sum those deltas with
the matching `result.remainders` delta to recover the exact displayed local
total, even when the remainder is zero. A nested remainder carries the
same `parent_claim_id` and evidence IDs as the groups at its level. The
evidence includes the overall totals and the baseline and assessment reads
for each ancestor and the current level.

`max_depth` caps the number of dimension levels and defaults to three.
The planner budgets two queries for the overall comparison and two for
each level, plus any additional owner reads for a fallback. It leaves a
level unstarted when its pair exceeds the remaining query budget. A cap
reached before the requested path is complete yields a partial result
with the reconciled levels. An empty ranking or zero leading contribution
stops further drill-down with `NO_DISPLAYED_CONTRIBUTION`. A nonzero ratio
leader rounded to zero stops with `LEADER_BELOW_DISPLAY_PRECISION`.

### Follow up to two ordered root branches

The development checkout accepts `max_branches: 2` when
`drill_down: true`. The first-level ranking is shared. It selects the
first two groups with nonzero displayed deltas in the published order,
subject to `top_k`. Each path then follows its first nonzero displayed
child through the subsequent dimensions, without creating additional
paths. The planner visits each dimension in order, completing each
parent's pair before the next parent at that level.

For example, three dimensions and two paths that can both descend need
up to twelve reads, two for the overall totals, two for the first ranking
and up to four per subsequent dimension, before fallback or population
queries. The same `max_depth`, `max_queries` and other session budgets
cap the work. The result stops at the first limit or unavailable breakdown
and retains completed parent reconciliations as a partial outcome.
Whenever neither path can descend while dimensions remain, the planner
reports `NO_DISPLAYED_CONTRIBUTION`. The default and explicit
`max_branches: 1` retain the single-path behavior.

The [DuckDB drill-down fixture](../../products/akidb-a/test/drilldown-duckdb.test.mjs)
shows how a smaller net change can contain larger opposing movements.
The overall revenue change is USD 18.00. The first level ranks North at
USD 12.00 and South at USD 6.00. The six-read plan follows North.
A fresh session authorized for South alone uses four more reads on the
same snapshot and reconciles USD 30.00 from web and −USD 24.00 from
stores to South's USD 6.00. The fixture excludes another workspace and
unpaid rows on both paths.

The two-branch goal with `allowed_dimensions: ['region', 'channel']`,
`drill_down: true`, `max_branches: 2` and `budget: { max_queries: 8, top_k: 2 }`
completes both channel breakdowns in the same session. Each parent's
breakdown has its own evidence pair and reconciles separately, including its matching
remainder when groups are omitted. Ratios use the original full-period
weights across both paths.

### Choose the next dimension from the data

Set `dimension_order: 'adaptive'` with `drill_down: true` and an omitted or
explicit `max_branches: 1` to choose each level's dimension instead of
following the supplied order. Other combinations return `INVALID_REQUEST`.
The root level is also chosen adaptively among all allowed dimensions. At
each level, for the current parent, the planner evaluates every remaining
allowed dimension by running the same authorized query pair the ordered path
would run for that dimension under the same ancestor filters. It chooses the
dimension whose leading displayed group has the largest absolute unrounded
contribution, breaking ties by the supplied order. The chosen dimension's
breakdown becomes that level's claims exactly as in the ordered path, and
deeper levels retain the selected ancestor filters.

Every candidate pair is authorized by the host and its evidence is published,
so readers can see what was compared. Evidence entries for candidates that
were not chosen carry `candidate: true`; the chosen pair remains unmarked and
is referenced by the level's claims. Each adaptive level's claims include
`dimension_selection: { order: 'adaptive', candidates: [{ dimension,
leading_contribution }] }`, using the same exact decimal-string format as
`delta`. Supplied-order claims carry no such field.

Each candidate pair costs two reads, one for each period, so a level with `k`
remaining allowed dimensions costs `2 × k` queries. Every candidate read
counts against `max_queries`. If the candidates for a level do not fit in the
remaining budget, the planner stops at the last completed level with a partial
result, as the ordered path does. `max_depth` and the other session limits
apply unchanged. The host still limits the candidate set through
`allowed_dimensions`; an unauthorized dimension is never read.

Adaptive results include the warning `ADAPTIVE_SELECTION`. It tells readers
that the path was selected from the data, so its contributions are
exploratory rather than a prespecified test. `dimension_order` is part of the
goal and plan identity, so supplied and adaptive sessions never share plan or
result fingerprints. Replaying an adaptive session reproduces the same
choices and passes the same fingerprint checks.

## Backtest a forecast against baselines (preview)

```js
import { backtestForecast } from 'akidb-a';

const values = [2, 5, 8, 11, 14, 17, 20, 23, 26, 29];
const report = backtestForecast({ values, horizon: 1, season_length: 1 });
console.log(report.best); // { name: 'drift', mean_mase: 0 }
```

Compare four deterministic baselines: `naive` repeats the last non-null
training value; `seasonal_naive` uses the value one season before the target
step, stepping back whole seasons over gaps; `drift` extends the line
through the first and last non-null training values, measured by position,
to the target position, so a gap neither steepens nor shortens it; and
`seasonal_mean` averages training values in the target phase. `seasonal_naive`
and `seasonal_mean` require `season_length` of at least two. Default methods
omit them with a warning when the season is one; explicitly requesting them
is rejected.

`values` holds 8–3660 equally spaced finite numbers or `null` gaps. `horizon`
and `season_length` are integers from 1 to 366. `min_train` defaults to
`max(2 * season_length, 8)` and must be at least two. The request is rejected
with `INVALID_REQUEST` when the series has fewer than `min_train + horizon`
positions; the contract defines no `INSUFFICIENT_DATA` code. `interval.coverage`
is 0.8, 0.9 or 0.95 and defaults to 0.9.

For every rolling origin `t` from `min_train` to `values.length - horizon`,
the baselines fit only `values[0..t)` and forecast steps 1 to `horizon`.
Non-null targets are scored per method and step with the count, MAE, RMSE and
MASE; `mean_mase` averages the step MASE values and `origins` counts the
rolling origins. MASE divides each absolute error by the in-sample MAE of the
one-step seasonal naive baseline (naive when `season_length` is one) computed
on that origin's training window alone. A zero scale is skipped, reported with
`ZERO_MASE_SCALE`, and leaves MASE null. `best` selects the lowest `mean_mase`;
ties follow method order. When no method has a defined mean MASE, ranking falls
back to mean absolute error.

Prediction intervals use nearest-rank empirical quantiles of absolute backtest
errors at each step. For the final forecast at origin `values.length`, `q` is
the requested coverage quantile over backtest errors from origins strictly
before the final origin, and the reported interval is `point ± q`. A second
pass repeats this per origin, building each interval only from errors whose
targets were known before that origin, and reports the observed fraction
inside as `interval_coverage`. An origin with fewer than ten earlier errors
is not checked. Fewer than ten backtest errors leave the final interval null,
and a step with no checked origin has null coverage. Either adds
`INSUFFICIENT_INTERVAL_ERRORS`.

Each origin receives a private copy of its training prefix, so later values
cannot enter a forecast. A runtime self-check also recomputes forecasts with
later positions replaced by `NaN` sentinels and reports
`leakage_check: 'passed'`. Results always include `FORECAST_NOT_CAUSAL`:
backtests extrapolate past patterns and make no causal or scenario claim.
Outputs use plain JavaScript numbers without internal rounding. This is a P2
preview outside the 1.1 release contract.

## Describe associations and compare independent means

```js
import { compareGroups, correlate } from 'akidb-a';

const x = [2, null, 4, 6];
const y = [1, 2, 4, 15];
console.log(correlate({ method: 'spearman', x, y }).n); // 3 complete pairs
const report = compareGroups({
  design: 'independent', confidence: 0.95,
  groups: [{ name: 'east', values: [2, 4, 6] }, { name: 'west', values: [1, 2, 4, 15] }],
});
console.log(report.contrasts[0].difference); // -1.5
```

`pearson` uses values and `spearman` uses average ranks for ties. Both
omit pairs containing null before computing the coefficient. Constant
series and fewer than two complete pairs yield null. These descriptive
associations carry no causal claim or significance test.

For [two-sided Welch tests](https://www.itl.nist.gov/div898/handbook/eda/section3/eda353.htm),
confirm independent observations within and across groups, approximately
normal sampling distributions of the means, and ignorable missingness.
The caller must verify these assumptions. Use a separate design for
paired measurements, repeated sessions or ordered time series.
Provide 2–16 uniquely named groups with at most 10,000 entries combined.
Each group's missing readings are counted and omitted. Contrasts with
fewer than two usable values on either side, zero combined standard error
or insufficient numerical range suppress inference.
If a nonconstant sample's combined standard error rounds to zero, the
contrast reports `NUMERIC_RANGE`. Constant samples with zero combined
standard error report `ZERO_STANDARD_ERROR`.

Each contrast estimates left mean minus right mean. Confidence defaults to
0.95 and permits 0.5–0.9999. For `m` planned pairs including unavailable ones,
[Bonferroni](https://www.itl.nist.gov/div898/handbook/prc/section4/prc473.htm)
uses the smaller of 1 and `m × p` for the adjusted p-value. Simultaneous
intervals use tail probability `(1 − confidence) / m` split across both
tails. The Student calculation uses the
[incomplete beta continued fraction](https://dlmf.nist.gov/8.17#E22).
`P_VALUE_UNDERFLOW` means a positive tail rounded to zero.

## Compare predeclared groups on a snapshot

Run `npm run example:comparison` in `products/akidb-a`. This example compares
mean orders per participant in two synthetic cohorts over one UTC period.
It observes means of three and five orders. The simultaneous 95% interval
for control minus pilot includes zero.

```js
const family = {
  metric: 'orders', group_dimension: 'cohort',
  unit_dimension: 'participant', groups: ['control', 'pilot'],
};
const host = {
  authorize,
  comparison_design: { ...family, design: 'independent', version: 1, minimum_units: 5 },
};
const handle = await startAnalysis(model, {
  goal: 'compare_groups', dataset: model.dataset, period, ...family,
}, host);
const session = await handle.result;
```

Declare the family and sampling design before seeing the outcomes. Only the
host can attest independence within and between groups. It must also judge
whether the group means are approximately normal and missing observations
can be ignored. Paired, clustered and serially dependent observations need
another design. The comparison makes no causal claim.

One exact grouped catalog plan computes a count or sum per observed unit
in each group. The sampling frame contains units present in the authorized
facts during the period. To include zero-activity units, represent them in
those facts. For example, use a sum with an explicit zero-valued observation
or a registered count whose filter excludes the placeholder row. A plain
count includes the placeholder. A sum with no non-null inputs gives a
missing observation. Each unit receives equal weight regardless of the
number of rows behind it.

The two dimensions must be distinct and authorized. The query needs depth
two and reads at most 10,000 aggregated cells across all groups, subject to
the owner's lower row and byte limits. Select two to five named groups in
the exact order declared by the host. Only those groups enter the tests.
The cell bound covers the entire grouped result before selecting the family.
The host sets a minimum of 2–5,000 units per group. Missing or overlapping
unit identities within the family, a missing or lossy aggregate, an
undersized group or an undefined contrast suppress the **entire** family.
Small group summaries can still reveal individual information. Choose a
minimum suited to the sensitivity and sampling design of the dataset.

`result.comparison` contains group counts and means, all pairwise signed
mean differences, standard errors, Welch degrees of freedom, two-sided
p-values, Bonferroni adjustments and simultaneous 95% intervals. The
family includes every pair even when `top_k` is one. Pairwise comparisons
share groups, so the conservative Bonferroni correction requires no
independence between their tests. Group names and the design version are
public. The SDK withholds unit keys and vectors. Validation checks sample
sizes, the ordered family, plausible degrees of freedom and the reference
to the authorized aggregate. It recomputes tails, intervals and decisions
from the reported effect, standard error and degrees of freedom.

Run `npm run bench:calibration -- --full` for the independent-normal
simulation and inspect the per-design error, power and interval coverage.
Power depends on the sample sizes and variances. A non-significant
comparison alone cannot establish equivalence.

## Trace and replay a published analysis

Start with a completed or partial session and inspect `result.outcome`
and `result.warnings`. A `completed` session can have an `insufficient_data`
outcome with a measured population or coverage report. The planner emits
no business finding for a failed population check. Read the planner version
from `result.manifest.planner_version`.

Each node in `result.claim_graph` identifies a complete typed value. For
example, `/claims/1` addresses a contribution and `/series/trend` addresses
the slope and its sample counts. Paths are JSON pointers relative to
`result`. When present, `parent_claim_id` identifies the parent node.
Each entry in `evidence_indices` points to a zero-based position in
`result.evidence`. Those records carry query fingerprints, windows,
dimensions, operator versions and a reference to the manifest. The
publisher rebuilds the graph from the validated values and checks every
path, ordered edge and operator before admitting the report.

The manifest records the registered dataset and metric versions, snapshot
ID, observation time, certified UTC coverage, visible dimensions and join
cardinalities. A time predicate on the owner's facts makes coverage unknown.
The grain describes the count of keys within one workspace. Physical columns,
row predicates, principal IDs and raw samples stay private. Session parameters
and limits are in `request`, with actual usage in `budget_usage`.

Pass the original value from `await handle.result` to this helper. It
looks up one cited evidence record and, when available, returns a replay.

```js
import { getAnalysisEvidence, replayAnalysis } from 'akidb-a';

export async function inspectEvidence(model, session, host) {
  const { result } = session;
  const node = result?.claim_graph.find(item => item.evidence_indices.length > 0);
  if (!node) return null;
  const evidenceId = result.evidence[node.evidence_indices[0]].evidence_id;
  const metadata = await getAnalysisEvidence(model, session, evidenceId, host);
  if (result.manifest.replay_unavailable) return { metadata };
  const handle = await replayAnalysis(model, session, host);
  return { metadata, replay: await handle.result };
}
```

The SDK keeps in-memory receipts keyed by the original frozen session.
Each receipt records approved plans, including drill-down filters, and
private scope digests. Evidence lookup requires fresh authorization of the
original goal and the requested query. It returns the published metadata
without reading rows, even when replay retention is off. Unknown evidence
fails with `UNKNOWN_EVIDENCE`.

To carry a receipt across processes, call
`exportAnalysisReceipt(model, session, { key })` on a session this process
published. It returns a plain JSON record with the session, the receipt and
an HMAC-SHA256 `mac` over the other fields. It holds no host callbacks,
database handles or raw rows. The key must be a `Uint8Array` or Buffer of
at least 32 bytes; otherwise the call fails with `INVALID_REQUEST`. Export a
non-retained session as well; its record keeps `retained: false`. An unknown
session fails with `UNKNOWN_EVIDENCE`. The host owns the store and the key;
the SDK does not persist or send either.

Call `importAnalysisReceipt(model, record, { key })` to check the format,
version, key, MAC and model digest, then rebuild and freeze the session and
register its receipt. A wrong key, a changed field or a malformed record
fails with `INVALID_RESULT`. A model digest mismatch fails with
`INVALID_SOURCE`. Evidence lookup on the imported session reauthorizes the
original goal and the cited query, then returns the stored metadata without
reading rows. Replay reauthorizes every approved query and rereads the
snapshot, and still refuses a record with `retained: false`. Importing the same record twice
returns distinct sessions. A plain JSON copy of the report or a
client-created object cannot stand in for the receipt; only a published
session or one rebuilt by `importAnalysisReceipt` is accepted.

Replay is opt-in. Keep the snapshot available, set `retain_for_replay: true`
on the host and supply a complete [reuse scope](akidb-a-runtime.md) with a
principal, policy version, source version and data revision. The SDK keeps
private SHA-256 digests of authorized aggregate rows, profiles and exact
ratio components for these sessions. It retains no rows or database
connections. An absent retention commitment or an incomplete initial scope
sets `manifest.replay_unavailable`. Replay requires the same registration
semantics, permits, budgets and source versions. The SDK checks each plan
before starting and checks again on each read. A refused preflight rejects
`replayAnalysis` before it returns a handle. After the handle is returned,
`handle.result` resolves to the terminal session. Check its `status` and
`error` when execution fails or is cancelled.

On replay the SDK bypasses its result cache, snapshot check reuse and
materialized rollups while retaining runtime admission and deadlines.
If the host caches data, its `authorize` callback must return a fresh reader
when the optional fourth argument has `purpose: 'replay'`. A metadata lookup
uses `purpose: 'evidence'`. The owner remains responsible for snapshot
immutability. Changes outside the measured aggregates are invisible to the
SDK.

Replaying a partial result preserves the original stopping point. The SDK
reauthorizes each approved query, including one stopped by an owner limit,
but rereads only steps that produced observations. This includes the first
half of a pair when the second half could not finish. If a rollup failed
and the owner read the facts, the planner reserves both original query
credits on replay. The replay's `budget_usage.queries` excludes the skipped
rollup and stopped reads. To use newly available capacity, start a new
analysis.

Every replay has new session, manifest and query identifiers. The result
fingerprint binds the resolved request, semantic plan, warnings, values and
ordered evidence links, excluding those volatile IDs, replay lineage and
elapsed time. Both input and result checks must pass before publication.
A mismatch fails with `INVALID_RESULT` and leaves the original intact.
Fingerprints support comparison. They provide no signature or new access
rights. Run `npm run example:diagnosis` for the complete example.

## Reproduce the checks

Run from `products/akidb-a` with Node.js 24 and Python 3.12.

```sh
node --test test/statistics.test.mjs test/statistics-reference.test.mjs
```

The [Python standard-library reference](../../products/akidb-a/test/support/statistics-reference.py)
checks 46 civil dates, 360 decimal cells, 64 correlations and 14 Welch
contrasts. It integrates the Student density by Simpson quadrature.
Absolute tolerances on these fixtures are 1e-13 for correlation, 1e-11
for raw and adjusted p-values and 1e-10 for interval endpoints.

On synthetic seed `20261216` the default thresholds with a seven-slot
cycle use 1,123 historical slots and assess 3,925 of 4,000 test slots.
Of 101 affected points, 100 are flagged. Two unaffected points are
flagged. Precision is 98.04%, recall 99.01% and the false-positive rate
is 2/3,824 (0.0523%). All six injected shifts are confirmed within the
first three affected observations. Four estimated starts match exactly
and two precede injection by one slot. These rates apply to this fixture
only.
