# AkiDB-A product requirements

**Agentic Analytics Engine** · Release candidate and requirements

[AkiDB v2.6.3](https://github.com/defai-digital/ax-db/releases/tag/v2.6.3)
distributes the [1.1.0-rc.4 SDK and CLI](../../products/ax-db-a/README.md)
and a [chart starter](../development/ax-db-a-charts.md). Section 2
describes what the candidate implements. Performance targets and stable
release criteria remain separate from measured results.

## 1. Product outcome

An agent should be able to ask how often a task succeeded, inspect the
definition of success and reproduce the result from identified inputs.
It should be able to cite a relevant document without changing the number.
The first evaluation will use one authorized chart and compare it
with the existing route before changing what users see.

| Capability | First priority | What the first implementation must show |
| --- | --- | --- |
| Semantic analytics | P0 · A02–A04 | Two callers get the same answer from a versioned definition of a run, its outcome and its reporting period. |
| Cross-engine analytics | P0 · A08 | A committed AkiDB-S snapshot supplies the facts. AkiDB-R can add evidence without changing the totals. |
| Automated statistical analysis | P0 · A05 | A profile reports missing data, distribution and sampling limits. Detection, attribution and inference follow in A10–A13. |
| Agent analysis interface | P0 · A01, A06, A07 | A typed request produces an authorized result, method, source versions and warnings through the host. |
| Adaptive OLAP acceleration | P1 · A09, A14 | Reused or incrementally refreshed results agree with recomputation at the same cutoff and under the same permissions. |

## 2. Current package and gaps

The upgrade baseline is AkiDB-A 0.1.0 from AkiDB v2.3.0.
The Node.js package retains [`compileCountRollup`](../../products/ax-db-a/index.mjs)
with a [TypeScript declaration](../../products/ax-db-a/index.d.mts). It
generates one DuckDB `GROUPING SETS` query over a trusted SELECT. The
owner comparison checks bindings, integer width, actual NULLs, subtotals
and an empty total on synthetic data.

The [M0 count baseline](../quality/ax-db-a-counts.md) measures one synthetic
chart on macOS. The [run SDK](../development/ax-db-a-runs.md)
checks the v1 `agent_runs` schema,
resolves revisions, computes `run_count` and `success_rate`, and profiles
one permitted dimension. The shadow comparison
compares the candidate with independent queries and switches it off again.
The [reference suite](../../products/ax-db-a/test/reference.test.mjs) runs
the examples in sections 7 and 8 and checks shuffled run histories against
Python calculations.
The [first A08 example](../development/ax-db-a-runs.md#5-check-a-report-across-the-three-components)
uses verified S snapshots and bounded R citations through a local host.

**1.1.0-rc.4** retains the embedded A01–A15 scope.
The [catalog and CLI](../development/ax-db-a-catalog.md) register models,
validate grain and controlled lookups, aggregate and rank exact measures
and profile permitted dimensions. [Statistics](../development/ax-db-a-statistics.md)
cover period comparisons, detection, attribution and inference.
The [runtime](../development/ax-db-a-runtime.md) and
[incremental refresh](../development/ax-db-a-refresh.md) are optional.
The [analysis session](../../products/ax-db-a/README.md#run-an-analysis-session)
supports change diagnosis, seasonal anomaly detection, quality profiling
and predeclared group comparisons. The published claim graph points to
query evidence. Replay requires a retained session and fresh authorization.

See the [candidate evidence](../quality/ax-db-a-1.1-rc.md) for platform and
test boundaries. Production charts still follow their existing route.
Stable promotion requires [4-hour runs](../development/ax-db-a-soak.md)
on the claimed platforms. Hosts supply source adapters and identity.
Automatic cross-engine synchronization and a managed service remain
outside the embedded candidate.

[A19–A23](#release-11-requirements) add composable metrics, snapshot check
reuse, optional pre-aggregation, a named-metric MCP server and model import.

## 3. Users and first decisions

| Consumer | Decision the product should support |
| --- | --- |
| Application owner | Can one chart use a shared definition and return exactly the same authorized figures as the existing route? |
| Agent developer | Can a typed request return a result, the method, its limits and a verifiable source without executing generated code? |
| AX Code and AutomatosX candidates | Can operators compare outcomes, latency and metered cost across runs while separating retries and workspaces? |
| Local application | Can the same metric run offline over an approved file with bounded resource use and no other AkiDB service? |

## 4. Principles and limits

Keep DuckDB for SQL execution, joins, scans, windows, aggregates
and physical query optimization. The engine build follows
[ADR-0004](../adr/0004-maintained-engine-forks.md): the pinned upstream
release today, and a maintained fork once it is qualified. Define business
meaning and analysis plans in AkiDB-A. Let the host own identity, permissions, connection lifecycle,
resource policy and presentation. A model can explain a result. The typed
numeric result remains authoritative for that calculation.

Keep S, R, MCP and model access optional. Exclude a BI user
interface, a general code runner, workflow scheduling, distributed SQL and
general ETL from the first release.

## 5. Architecture

The [analytics decision](../adr/0002-agentic-analytics.md) keeps the current
TypeScript interface and the host executor. The SDK design accepts named
datasets, metrics, dimensions, periods and limits. The host resolves
permissions. AkiDB-A validates a typed plan, selects operators and generates
parameterized SQL. The host runs it through an authorized DuckDB connection.
The response pairs typed results with provenance and diagnostics.

An independent application can supply its own authorized host. Consider a
Rust core only after measuring the relevant CPU, memory, Arrow transfer and
language binding costs.

## 6. Functional requirements

P0 covers the core beta. P1 covers the release candidate. P2 work has
separate evaluation criteria and does not block 1.0. A19–A23 belong to 1.1
and do not change the 1.0 candidate.

| ID | Priority | Requirement and acceptance test |
| --- | --- | --- |
| A01 | P0 | A typed SDK and local runner register a dataset and execute a plan through an approved owner. Preserve Arrow precision and existing count callers. |
| A02 | P0 | Expose dataset version, types, nullability, units, keys and time fields. Require declared relationships. |
| A03 | P0 | Version metrics, dimensions, grain, filters, aggregation and join cardinality. Reject ambiguous joins and unintended row multiplication. |
| A04 | P0 | Check count, sum, mean, extrema, distinct counts, ratios of sums, rollups, cubes, top K and time buckets against direct queries. Distinguish real NULLs from totals. |
| A05 | P0 | Profile row count, missingness, distinct values, ranges, quantiles and distributions. Label sampling, approximation, uncertainty and insufficient input. Limit samples to permitted fields. |
| A06 | P0 | Enforce workspace, row and column policy, read-only access, timeouts, cancellation and output limits. Return source and metric versions with a redacted plan. |
| A07 | P0 | Compare one detail and subtotal chart through the managed owner. Require parity in shadow mode and verify the switch back to the original path. |
| A08 | P0 | Read an authorized committed S snapshot. Attach bounded R evidence by stable identifiers. Expose separate versions, times and freshness gaps. |
| A09 | P1 | Reuse compatible results within a storage budget. Vary each [reuse key](../adr/0002-agentic-analytics.md#reuse-invalidation-and-recovery) field individually and require a miss. Test correction, deletion and revoked access even when the query is unchanged. |
| A10 | P1 | Compare periods and moving averages across time zones, missing intervals, repeated timestamps and zero denominators. |
| A11 | P1 | Test outlier and change detection against seeded data, including an IQR or MAD baseline and seasonal effects. Report thresholds, sample size and error rates. |
| A12 | P1 | Attribute changes to dimensions. Reconcile additive contributions. Use a metric-specific method or reject non-additive inputs. Label associations explicitly. |
| A13 | P1 | Check correlations, group comparisons and confidence intervals against independent references. Report assumptions, missing observations and multiple comparisons. |
| A14 | P1 | Track refresh positions, late updates, deletes and duplicates. Compare every incremental result to a full rebuild. Rebuild from snapshots if change coverage is uncertain. |
| A15 | P1 | Bound concurrency and queues, expose health and diagnostics, drain on shutdown and rehearse upgrades in a host or optional single-node service. |
| A16 | P2 | Compare forecasts with naive and seasonal baselines using rolling backtests, prediction intervals and leakage checks. |
| A17 | P2 | Accept explicit error and time budgets. Evaluate native approximations first. Fall back to exact evaluation or decline when accuracy cannot be established. |
| A18 | P2 | Isolate causal analysis and feature engineering behind opt-in contracts. Require identification assumptions, study design and checks against data leakage. |

### Release 1.1 requirements

The 1.1 candidate includes these capabilities. Run the
[4-hour qualification](../development/ax-db-a-soak.md) on a frozen SDK.
Existing SDK calls, models and results must keep working when a feature is
unused. The [status table](#release-11-status) lists the tests still open.

| ID | Requirement | Depends on |
| --- | --- | --- |
| A19 | Serve governed metrics to agents through an optional local MCP server. | – |
| A20 | Validate an identified snapshot once and reuse the successful check. | – |
| A21 | Optionally answer compatible queries from declared pre-aggregations. | A20 |
| A22 | Define filtered ratios, derived, cumulative and prior-period metrics. | – |
| A23 | Convert external semantic definitions into a model for review. | A22 |

#### A19 · MCP server

Add `akidb-a mcp --database FILE --policy FILE` over stdio. The operator
chooses both files, as for the [existing CLI](../development/ax-db-a-catalog.md).
Expose `list_metrics`, `explain_metric`, `query_metrics`, `profile_dimension`,
`compare_periods` and `explain_change`. The last two accept metric names,
dimensions and periods. The server reads the values itself. Add an optional
`description` and `synonyms` to metrics and dimensions. The SDK must remain
usable without the MCP server or any dependency it needs.

| Test | Pass condition |
| --- | --- |
| Same answer | For every request in the catalog reference suite, `query_metrics` and the CLI return identical schemas, rows, source versions and warnings. |
| Restricted catalog | With one of two metrics granted, the other name, description and synonyms appear in no tool list, result or error. Requesting it returns the same error as an unknown metric. |
| Closed surface | Requests carrying SQL, a file path, workspace, policy, extension or unknown field fail before any read. No tool registers a dataset or changes a metric. |
| Period and change tools | Both periods come from the same snapshot and grant. `explain_change` accepts `count` and `sum`, reconciles to the totals and rejects ratios, averages and distinct counts. |
| Untrusted text | Instructions planted in a description, synonym or data value do not change the tools, policy or SQL. Limit descriptions to 1,024 UTF-16 code units and reject synonyms that name two metrics or two dimensions. |
| Lifecycle | Cancellation interrupts DuckDB and the next request succeeds. A timeout, oversized result or malformed message returns a typed error. Standard output carries protocol messages only. |
| Clients | A scripted session and two independent MCP clients complete list, explain, query and denial on each claimed platform. |
| Agent benefit | Publish a fixed question set with known answers, including questions the model cannot answer. Compare these tools with raw SQL over the same data for the same models. Report accuracy, wrong answers and refusals. |

#### A20 · Reusable snapshot checks

Keep successful schema, nullability, grain and relationship checks in the
[runtime](../development/ax-db-a-runtime.md). Require the host's existing
`reuse` grant. Identify a check by the registered model, workspace, row
constraints, relationship, snapshot ID, `source_version`, `data_revision`,
`principal_id` and `policy_version`.
Row constraints belong in the identity because a key can be unique within
one caller's rows and repeated outside them. Without a runtime or a `reuse`
grant, validate on every query as today.

| Test | Pass condition |
| --- | --- |
| Same answer | All catalog reference plans return identical results with reuse off, on a first check and on a reused check, through the direct owner. |
| One check | Two different queries on one identity scan for duplicate keys once. Verify with the generated SQL and runtime counters. |
| Identity | Changing each identity field individually forces a new check. Two principals share a check only when every field matches. |
| Failures | Duplicate keys, an invalid lookup or a wrong type fail on every attempt. A failed, cancelled or timed-out check is never stored. |
| Scoped duplicate | A duplicate outside the caller's row constraints leaves that caller's result unchanged and still fails a caller whose rows include it. |
| Invalidation | `clear()`, denied access and an incomplete source discard stored checks. An older request in flight cannot restore one. |
| Authorization | `authorize` runs on every request, including those that reuse a check. |
| Performance | Meet the [1.1 target](#10-proposed-qualification-and-performance-targets) with a checked-in benchmark. |

#### A21 · Pre-aggregations

Let a model declare rollups by metric, dimension and time bucket. The host
decides when to build and refresh them. AkiDB-A selects one only when it can
prove the same answer, and otherwise reads the facts. Store sum and count for
an average, and both sums for a ratio. Publish completed builds atomically.
Each rollup belongs to one exact scope. The host stores the build receipt and
supplies it with the grant. Row and time budgets limit a build.

| Test | Pass condition |
| --- | --- |
| Same answer | Over generated plans, each rollup result equals the fact result at the same snapshot, including NULL keys, empty input, decimals, 64-bit integers, rounding and top K. |
| Additivity | Combine rollup rows only for `count`, `sum`, `min` and `max`, and for averages and ratios through their stored components. Serve `count_distinct` only at the stored grouping with identical filters. |
| Time buckets | Day rollups answer month, quarter and year requests. A week rollup never answers a month request. A period that cuts through a bucket reads the facts. |
| Missing members | A query whose filter, dimension, metric or row constraint is absent from the rollup reads the facts. |
| Permissions | Two callers with different row constraints never receive each other's totals. A rollup either stores every constrained column or belongs to one exact scope. Revocation takes effect on the next request. |
| Staleness | Corrections, deletions, late rows and model version changes stop use of the old rollup until it is rebuilt. |
| Recovery | Interrupt a build before, during and after publication. Readers see the previous complete version or the new one. |
| Explanation | The result names the rollup and version, or gives a reason for reading the facts. Neither reveals restricted names or constraint values. |
| Limits | Builds honor cancellation, time and storage budgets. Reaching a limit leaves queries working from the facts. |

#### A22 · Metric types

Keep definitions as validated data with no SQL expressions. Compute with
exact integers or decimals and round once at the end. Deliver filtered ratios
first, then derived metrics, then cumulative and prior-period metrics.
Conversion metrics need a separate proposal.

| Test | Pass condition |
| --- | --- |
| Filtered ratio | The numerator and denominator can each be a count or sum with its own filter. Three paid orders out of four return `"0.75000000"` without a precomputed flag column. |
| Derived metric | Support addition, subtraction, multiplication and division over metrics in one dataset. A total cost of 12.00 over eight successful runs returns `"1.50000000"`. Subtotals use the underlying totals and never average the group results. |
| Invalid definitions | Reject cycles, unknown metrics, incompatible units in addition or subtraction, and any definition that exceeds fixed depth and size limits. |
| Versions | The result lists the version of every contributing metric the caller may see, and warns when others contributed. Changing an input metric requires a new version of each metric derived from it. |
| Permissions | A derived metric requires its own grant. `explain_metric` omits input metrics the caller cannot see. |
| Cumulative | Support month, quarter and year to date and trailing windows. Empty buckets stay in the series. Rolling ratios pool their components. Distinct counts are recomputed from the facts. |
| Prior period | Compare whole calendar buckets, including leap years and months of different lengths. A missing or zero baseline returns `null`. A period outside the snapshot's coverage carries a warning. |
| Reference | Seeded cases for every type match an independent Python calculation through both owners. |

Cost metrics also need authorized usage records, pricing versions and a rule
for attributing retries. The [platform requirements](agentic-data-platform.md#later-work-and-limits)
describe that work.

#### A23 · Semantic model import

Add an offline command that converts a supported definition file into a draft
AkiDB-A model and a report. The operator reviews and registers the draft.
Accept dbt's `semantic_manifest.json` at interface versions 0.9 and 0.214, and
[Apache Ossie](https://github.com/open-semantic-interchange/OSI/blob/main/core-spec/spec.md),
formerly Open Semantic Interchange, at the released versions 0.1.0 and 0.1.1.
Exclude its 0.3.0 development draft. Recommend the dbt manifest over the OSI
file that dbt writes, because that file [loses the meaning](../development/ax-db-a-import.md)
of cumulative and offset metrics.

| Test | Pass condition |
| --- | --- |
| Pinned input | Accept only listed specification versions. Reject any other version by name. |
| No silent loss | Each source metric, dimension and relationship is either converted or listed in the report with its location and reason. Any unsupported item gives a nonzero exit unless the operator explicitly accepts a partial draft. |
| Expressions | Convert only recognized aggregate forms. Never copy or execute SQL text from the input. |
| Required context | Ask the operator for a missing workspace column, grain, exact type or unit. Never guess one. |
| Same answer | For a published example model, the converted metrics match independent reference queries. |
| Safety | Malformed, oversized and deeply nested files fail within fixed limits. The command opens no database and makes no network request. |
| Repeatable | The same input and version produce the same draft bytes. |

Exclude MetricFlow and Cube as runtime dependencies. MetricFlow requires a
dbt project and Python. Cube adds a service to an embedded library.

#### Release 1.1 status

The feature-specific measurements below ran on macOS arm64.

| ID | Guide | Open |
| --- | --- | --- |
| A19 | [MCP server](../development/ax-db-a-mcp.md) | A local [model comparison](../quality/ax-db-a-local-comparison.md#verified-analytics-preview) used one model on synthetic tasks. Matched successful diagnoses and broader workload coverage are still needed. |
| A20 | [Reused checks](../development/ax-db-a-runtime.md#reuse-snapshot-checks-11) | None on this platform. The [benchmark](../quality/ax-db-a-acceleration.md) meets the target. |
| A21 | [Rollups](../development/ax-db-a-rollups.md) | Ships as an optional feature. The [performance target](../quality/ax-db-a-acceleration.md) was missed: 29% to 57% instead of 10% at one million rows. |
| A22 | [Metric types](../development/ax-db-a-catalog.md#build-metrics-from-other-metrics-11) | None on this platform. |
| A23 | [Import](../development/ax-db-a-import.md) | None on this platform. |

See the [candidate qualification record](../quality/ax-db-a-1.1-rc.md)
for packaged checks. The 4-hour requirement remains open on all three
native platforms.

## 7. Metric and source semantics

The SDK implements this first metric definition.

```yaml
metric: success_rate
version: 1
source: agent_runs
grain: [workspace_id, run_id]
eligible_outcomes: [succeeded, failed]
numerator: succeeded_runs
denominator: run_count
aggregation: ratio_of_sums
zero_denominator: null
unit: fraction
result_type: "DECIMAL(9,8)"
rounding: half_even
time_field: completed_at
timezone: UTC
dimensions: [agent_id, model_id, day]
```

Select the latest permitted state of each run at the snapshot cutoff.
Deduplicate identical deliveries and reject conflicting revisions. Apply the
completion period and eligibility rules to that state. Keep attempts separate.
For each subtotal recompute the ratio from the underlying counts.
Keep exact integer counts and round the final fraction once, to eight
decimal places, with ties to even. Encode two wins in ten eligible runs
as `"0.20000000"` in JSON. The UI can display **20%**. Preserve a zero
denominator as JSON `null`.

| Test input | Expected observation |
| --- | --- |
| Model A succeeds once in one run. Model B succeeds once in nine runs. | Two successes in ten runs gives **20%**. Averaging the two model rates would give about 55.56%. |
| A failed attempt is retried successfully in the same run. Its final event is delivered twice. | The run contributes once, with its final outcome. |
| One run has two document references. | Both references remain accessible if authorized. The denominator stays ten. A direct join that produces eleven facts fails the test. |
| No eligible run, an in-progress run, or data from another workspace | Zero eligible runs yields a NULL rate. Other workspaces and in-progress runs contribute nothing. |

Use complete, authorized fact sets for totals. AkiDB-S exports or snapshots
must be committed and identified. Use explicit interchange for Turso data.
An R top-K result is evidence for a statement and cannot define the full
population. Record each source's version, observed time and completeness.
Reject a request that requires a common cutoff when it cannot be established.

Use native DuckDB functions first. A custom operator must declare its input
types, deterministic seed where relevant, reference method, version and
resource limits. Evaluate an extension only after a reproducible profile
isolates the bottleneck.

## 8. Proposed agent interface

The [Node.js API](../../products/ax-db-a/index.d.mts) retains
`compileCountRollup` and exposes `agentRuns`, `analyzeRuns`,
`profileRuns`, `registerDataset`, `analyze` and `profileDataset`.
See the [package exports](../../products/ax-db-a/README.md#run-a-local-analysis)
for evidence, statistics and operational methods. The tool names below
remain proposals for application adapters. The [MCP server](#a19--mcp-server)
exposes its own read-only set. Dataset registration and metric
definition stay with the host.

| Purpose | Candidate operations |
| --- | --- |
| Catalog and metrics | `register_dataset`, `describe_dataset`, `define_metric`, `list_metrics`, `explain_metric` |
| Explore and compare | `profile_dataset`, `analyze`, `compare_periods` |
| Diagnose | `detect_anomalies`, `explain_change`, `test_hypothesis` |
| Inspect and control | `explain_plan`, `get_job`, `cancel_job` |
| Advanced evaluation | `forecast` |

The SDK accepts this request through `analyzeRuns(request, host)`.
The end date is exclusive. The host derives the workspace from the caller.

```json
{
  "dataset": "agent_runs",
  "metrics": ["success_rate", "run_count"],
  "group_by": ["model_id"],
  "period": {"start": "2026-11-01", "end_exclusive": "2026-12-01", "timezone": "UTC"},
  "mode": "exact",
  "budget": {"timeout_ms": 30000, "max_rows": 1000}
}
```

`run_count` counts eligible runs and is the denominator of `success_rate`. Return
a schema, Arrow data or bounded JSON, query ID, source manifest, metric
versions, method, exactness, warnings, elapsed time, cache status and evidence
references. Use decimal strings with declared scale for decimals and strings
for 64-bit integers in JSON. Include sample size and uncertainty when the
method needs them. Distinguish denied access, unknown metrics, ambiguous
joins, incomplete inputs, cancellation and exhausted budgets. Never present
a partial result as complete.

For the ten eligible runs in section 7, the JSON rows are shown below.
The full response also carries the schema and provenance.

```json
[
  {"model_id": "A", "success_rate": "1.00000000", "run_count": "1"},
  {"model_id": "B", "success_rate": "0.11111111", "run_count": "9"}
]
```

Run the same request with `"group_by": []` to check the total. Expect
`{"success_rate": "0.20000000", "run_count": "10"}`. Adding citations
must leave all three values of `run_count` unchanged.

## 9. Safety and reliability

- Use registered datasets and typed plans for agents. Keep the existing
  trusted SQL function behind the owner. Deny caller-supplied file paths,
  executable snippets, extensions and arbitrary SQL. Treat documents as data.
- Default embedded work to local access. Restrict files and network at the
  host boundary. Authenticate service calls and protect them in transit.
  Reauthorize execution, cached reads, evidence and expiring downloads.
- Cap threads, memory, spill, queue, time and output. Measure process memory
  independently of DuckDB's [buffer manager limit](https://duckdb.org/docs/2.0/operations_manual/limits).
  Cancel work and discard unfinished artifacts on timeout.
- Log identifiers and versioned decisions with sensitive parameters, rows,
  credentials and source text excluded. Pin dependencies, review licenses
  and the software bill of materials, and test upgrades and rollback.

## 10. Proposed qualification and performance targets

Use M0 measurements to evaluate thresholds. The following figures
remain candidate targets. The single-chart baseline does not qualify
a dashboard or the metric SDK.

| Check | Test and candidate target |
| --- | --- |
| Correctness | All deterministic grain, join, NULL, empty input, ratio, integer and decimal fixtures agree with reference queries. Declare floating-point tolerances in advance. |
| Permissions | All negative cases for workspace, columns, restricted metrics, unapproved sources, revoked access and stale cached results must pass. |
| Uncached overhead | On matched queries with a direct baseline of at least 100 ms, target p95 through AkiDB-A at most 1.15 times direct p95. Compare identical SQL, bindings and encoding. Report absolute overhead for shorter queries. |
| Dashboard | For ten preselected compatible charts, target a 30% reduction in end-to-end time to all results versus separate queries. Report p95, slower cases and incompatible charts. Disclose cache state for each series. |
| Load | Measure 1, 4, 8 and 16 clients separately. Report p50, p95, p99, queue delay, peak RSS, spill, failures and cancellations. No deadlocks or resource overruns. |
| Recovery | Interrupt reads, refreshes, publication and cache writes. On lost acknowledgement read the active manifest first. Verify the complete visible version against a full rebuild at its own cutoff. Reject partial output. |
| Statistics | Compare seeded fixtures against independent SQL, Python or R implementations. Report precision, recall and false positives for detection, and forecast error versus baselines. |
| Snapshot checks (1.1) | At one and five million rows, target a p95 reduction of at least 60% for a reused check against validation on every query. Report equivalent SQL alongside. |
| Pre-aggregation (1.1) | At one million fact rows and up to 10,000 rollup rows, target p95 at most 10% of the same uncached query on the facts with A20 active. Report build time, storage, the hit rate and slower cases. |
| Release | Verify provenance, S snapshots, R evidence, owner integration and fallback. Run a 4-hour mixed workload per claimed platform without crashes, data contamination or unresolved severe failures. |

Pin hardware, DuckDB version, input order, snapshot, concurrency, thread
count and resource limits. Compare cold with cold and warm with warm. Run
at least five independent repetitions. Collect enough observations within
each series for the reported percentiles and publish sample sizes, failures
and regressions. Five observations alone cannot characterize tail latency.

Use synthetic 100,000, one million and ten million row datasets with skew
and high cardinality. Include dashboard and TPC-H-derived SF1 and SF10
queries, with SF100 optional. These are internal comparisons without a TPC
certification claim. Target macOS 27+ Apple Silicon and Ubuntu 24.04 AMD64.
Require native Windows x64 qualification before claiming stable coverage.

## 11. Delivery milestones

| Phase | Exit criteria |
| --- | --- |
| M0 · Baseline | Reproducible direct DuckDB comparisons, pinned inputs and versions, a documented result contract and known limitations. |
| M1 · Core beta | A01–A08 pass. Start with one versioned metric and one reversible shadow chart. Complete policy, numerical, source and platform tests before beta. |
| M2 · Release candidate | A09–A15 pass. Verify refresh and invalidation, diagnostics and statistics. Freeze the public API and publish operations guidance. |
| M3 · Stable 1.0 | Verify the independent SDK, platform matrix, 4-hour runs, recovery and upgrade policy. Resolve severe defects. |
| 1.1 · Adoption | Each shipped item among A19–A23 passes its tests on the claimed platforms. Keep [ADR-0002](../adr/0002-agentic-analytics.md) current for reused checks and rollups. Repeat the 4-hour run on the 1.1 candidate. |
| M4 · Advanced | Evaluate A16–A18 separately, with independent accuracy and performance evidence. |

### Next qualification work

Run these three workstreams in parallel. Freeze the candidate before
starting duration runs. Record the SDK, driver, DuckDB and platform
identities with each result.

| Priority | Workstream | Acceptance evidence |
| --- | --- | --- |
| P0 | Improve noisy seasonal detection | Preserve the existing sales and meter fixtures. Use separate development data for threshold or method selection, then evaluate on held-out noise cases. Report point precision, recall and false alarms by noise and history length, plus separate onset and confirmation results for sustained shifts. The meter targets are 85% precision and 80% recall for effects of at least four noise standard deviations; report smaller effects without a target, because no detector can reach these targets on 2-sigma points. Keep the coverage gate for missing or undersized buckets. Evaluation harness: [noise evaluation](../quality/ax-db-a-noise-evaluation.md). |
| P0 | Qualify platform stability | Collect continuous 4-hour reports from native Apple Silicon, Ubuntu 24.04 AMD64 and Windows x64. Verify the original reports using the matching checkout and the existing duration gate. Retain progress logs and any interrupted reports with the matching candidate identity. |
| P0 | Validate a saved KPI in the consuming application | Compare one registered count KPI against the authoritative chart on the same snapshot and row policy. Exercise authorized, empty and denied requests, then switch the shadow off and verify the authoritative response. Run the local rehearsal before a production trial on an approved chart. |

Use synthetic and representative cases where the ordered drill-down misses an
important contribution to qualify bounded multi-branch exploration. The
[development comparison](../development/ax-db-a-statistics.md#follow-up-to-two-ordered-root-branches)
shares totals and the first ranking across two paths. Require each child
breakdown to reconcile to its authorized parent, preserve ordered query
evidence and stop at the existing limits. Report query cost alongside
diagnostic coverage. Cross-process replay requires a
durable, versioned record that binds the plan to its source and policy
identities and supports reauthorization after restart.

## 12. Success measures

Track chart coverage, fallback success, time to first chart, bytes scanned,
typed task completion, reference agreement, provenance coverage, corrections
requested by users, latency, freshness, memory and cache cost. Report failures
as well as successes. Verify isolation with explicit tests even when no
incidents have been reported.

## 13. Risks and controls

| Risk | Control |
| --- | --- |
| A valid query gives a misleading business number | Version the grain, filters, units, time zone, join rules, precision and denominator. Keep golden examples. |
| Stale evidence changes the explanation | Keep source positions separate. Surface gaps and block results that require missing evidence. |
| Reuse crosses a permission or version boundary | Bind reuse to the effective policy and complete input identity. Reauthorize and test revocation. |
| A reused check or rollup hides changed data | Bind both to the snapshot, source version and data revision. Compare with a full read and default to validation on every query. |
| Model descriptions steer an agent | Treat descriptions as operator-reviewed data. Enforce policy in the SDK regardless of what the agent requests. |
| Optimization costs more than it saves | Compare the full workload and retain a per-route fallback with equivalent policy. |
| A diagnosis is mistaken for cause | Return methods, assumptions and limits. Reserve causal claims for separately reviewed designs. |

## 14. Decision and first delivery

Keep DuckDB as the engine, on the build that [ADR-0004](../adr/0004-maintained-engine-forks.md)
selects. Build reusable metric semantics, source contracts,
statistical tools and workload optimization around it. Begin with a direct
reference query, the success-rate fixtures and a shadow chart. Require
measured parity and an exercised rollback before routing user traffic.

## 15. References

- [AkiDB-A in the release](https://github.com/defai-digital/ax-db/blob/v2.6.3/products/akidb-a/README.md) and [platform requirements](agentic-data-platform.md)
- DuckDB [grouping sets](https://duckdb.org/docs/2.0/sql/query_syntax/grouping_sets), [aggregate functions](https://duckdb.org/docs/2.0/sql/functions/aggregates) and [profiling](https://duckdb.org/docs/2.0/dev/profiling)
- DuckDB [workload tuning](https://duckdb.org/docs/2.0/guides/performance/how_to_tune_workloads) and [execution safeguards](https://duckdb.org/docs/2.0/operations_manual/securing_duckdb/overview)
- [dbt Semantic Layer architecture](https://docs.getdbt.com/docs/use-dbt-semantic-layer/sl-architecture) for a comparison of shared metric definitions
- [Cube pre-aggregation matching](https://docs.cube.dev/docs/pre-aggregations/matching-pre-aggregations) and [dbt metric types](https://docs.getdbt.com/docs/build/metrics-overview) for A21 and A22
- [MotherDuck MCP server](https://github.com/motherduckdb/mcp-server-motherduck) and [dbt MCP tools](https://docs.getdbt.com/docs/dbt-ai/mcp-available-tools) for A19
- [dbt](https://docs.getdbt.com/blog/semantic-layer-vs-text-to-sql-2026) and [independent](https://arxiv.org/abs/2604.25149) comparisons of semantic context and text-to-SQL, as input to the A19 agent test
