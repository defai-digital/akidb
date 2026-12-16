# AkiDB-A product requirements

**Agentic Analytics Engine** · Release candidate and requirements, 16 December 2026

[AkiDB v2.4.0](https://github.com/defai-digital/akidb/releases/tag/v2.4.0)
distributes the [1.0.0-rc.3 SDK and CLI](../../products/akidb-a/README.md)
and a [chart starter](../development/akidb-a-charts.md). Section 2
describes what the candidate implements. Performance targets and stable
release criteria remain separate from measured results.

## 1. Product outcome

An agent should be able to ask how often a task succeeded, inspect the
definition of success and reproduce the result from identified inputs.
It should be able to cite a relevant document without changing the number.
The first evaluation will use one authorized AX BI chart and compare it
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
The Node.js package retains [`compileCountRollup`](../../products/akidb-a/index.mjs)
with a [TypeScript declaration](../../products/akidb-a/index.d.mts). It
generates one DuckDB `GROUPING SETS` query over a trusted SELECT. The
[AX BI test](../../products/akidb-a/test/ax-bi.test.mjs) compares Arrow results
with separate queries using the existing owner. It checks bindings, integer
width, actual NULLs, subtotals and an empty total on synthetic data.

The [M0 count baseline](../quality/akidb-a-counts.md) measures one synthetic
chart on macOS. The [run SDK](../development/akidb-a-runs.md)
checks the v1 `agent_runs` schema,
resolves revisions, computes `run_count` and `success_rate`, and profiles
one permitted dimension. The [AX BI shadow test](../../products/akidb-a/test/ax-bi-runs.test.mjs)
compares the candidate with independent queries and switches it off again.
The [reference suite](../../products/akidb-a/test/reference.test.mjs) runs
the examples in sections 7 and 8 and checks shuffled run histories against
Python calculations.
The [first A08 example](../development/akidb-a-runs.md#5-check-a-report-across-the-three-components)
uses verified S snapshots and bounded R citations through a local host.

**1.0.0-rc.3** implements the embedded A01–A15 scope.
The [catalog and CLI](../development/akidb-a-catalog.md) register models,
validate grain and controlled lookups, aggregate and rank exact measures
and profile permitted dimensions. [Statistics](../development/akidb-a-statistics.md)
cover period comparisons, detection, attribution and inference.
The [runtime](../development/akidb-a-runtime.md) and
[incremental refresh](../development/akidb-a-refresh.md) are optional.

See the [candidate evidence](../quality/akidb-a-rc.md) for platform and
test boundaries. Production charts still follow their existing route.
Stable promotion requires [24-hour runs](../development/akidb-a-soak.md)
on the claimed platforms. Hosts supply source adapters and identity.
Automatic cross-engine synchronization and a managed service remain
outside the embedded candidate.

## 3. Users and first decisions

| Consumer | Decision the product should support |
| --- | --- |
| AX BI team | Can one chart use a shared definition and return exactly the same authorized figures as the existing route? |
| Agent developer | Can a typed request return a result, the method, its limits and a verifiable source without executing generated code? |
| AX Code and AutomatosX candidates | Can operators compare outcomes, latency and metered cost across runs while separating retries and workspaces? |
| Local application | Can the same metric run offline over an approved file with bounded resource use and no other AkiDB service? |

## 4. Principles and limits

Keep upstream DuckDB for SQL execution, joins, scans, windows, aggregates
and physical query optimization. Define business meaning and analysis plans
in AkiDB-A. Let the host own identity, permissions, connection lifecycle,
resource policy and presentation. A model can explain a result. The typed
numeric result remains authoritative for that calculation.

Keep S, R, MCP and model access optional. Exclude a database fork, a BI user
interface, a general code runner, workflow scheduling, distributed SQL and
general ETL from the first release.

## 5. Architecture

The [analytics decision](../adr/0002-agentic-analytics.md) keeps the current
TypeScript interface and AX BI executor. The SDK design accepts named
datasets, metrics, dimensions, periods and limits. The host resolves
permissions. AkiDB-A validates a typed plan, selects operators and generates
parameterized SQL. The host runs it through an authorized DuckDB connection.
The response pairs typed results with provenance and diagnostics.

An independent application can supply its own authorized host. Consider a
Rust core only after measuring the relevant CPU, memory, Arrow transfer and
language binding costs.

## 6. Functional requirements

P0 covers the core beta. P1 covers the release candidate. P2 work has
separate evaluation criteria and does not block 1.0.

| ID | Priority | Requirement and acceptance test |
| --- | --- | --- |
| A01 | P0 | A typed SDK and local runner register a dataset and execute a plan through an approved owner. Preserve Arrow precision and existing count callers. |
| A02 | P0 | Expose dataset version, types, nullability, units, keys and time fields. Require declared relationships. |
| A03 | P0 | Version metrics, dimensions, grain, filters, aggregation and join cardinality. Reject ambiguous joins and unintended row multiplication. |
| A04 | P0 | Check count, sum, mean, extrema, distinct counts, ratios of sums, rollups, cubes, top K and time buckets against direct queries. Distinguish real NULLs from totals. |
| A05 | P0 | Profile row count, missingness, distinct values, ranges, quantiles and distributions. Label sampling, approximation, uncertainty and insufficient input. Limit samples to permitted fields. |
| A06 | P0 | Enforce workspace, row and column policy, read-only access, timeouts, cancellation and output limits. Return source and metric versions with a redacted plan. |
| A07 | P0 | Compare one AX BI detail and subtotal chart through the managed owner. Require parity in shadow mode and verify the switch back to the original path. |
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

The [Node.js API](../../products/akidb-a/index.d.mts) retains
`compileCountRollup` and exposes `agentRuns`, `analyzeRuns`,
`profileRuns`, `registerDataset`, `analyze` and `profileDataset`.
See the [package exports](../../products/akidb-a/README.md#run-a-local-analysis)
for evidence, statistics and operational methods. The tool names below
remain proposals for application adapters.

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
| Release | Verify provenance, S snapshots, R evidence, owner integration and fallback. Run a 24-hour mixed workload per claimed platform without crashes, data contamination or unresolved severe failures. |

Pin hardware, DuckDB version, input order, snapshot, concurrency, thread
count and resource limits. Compare cold with cold and warm with warm. Run
at least five independent repetitions. Collect enough observations within
each series for the reported percentiles and publish sample sizes, failures
and regressions. Five observations alone cannot characterize tail latency.

Use synthetic 100,000, one million and ten million row datasets with skew
and high cardinality. Include dashboard and TPC-H-derived SF1 and SF10
queries, with SF100 optional. These are internal comparisons without a TPC
certification claim. Target macOS 26+ Apple Silicon and Ubuntu 24.04 AMD64.
Require native Windows x64 qualification before claiming stable coverage.

## 11. Delivery milestones

| Phase | Exit criteria |
| --- | --- |
| M0 · Baseline | Reproducible direct DuckDB and AX BI comparisons, pinned inputs and versions, a documented result contract and known limitations. |
| M1 · Core beta | A01–A08 pass. Start with one versioned metric and one reversible shadow chart. Complete policy, numerical, source and platform tests before beta. |
| M2 · Release candidate | A09–A15 pass. Verify refresh and invalidation, diagnostics and statistics. Freeze the public API and publish operations guidance. |
| M3 · Stable 1.0 | Verify the independent SDK, platform matrix, 24-hour runs, recovery, AX BI integration and upgrade policy. Resolve severe defects. |
| M4 · Advanced | Evaluate A16–A18 separately, with independent accuracy and performance evidence. |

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
| Optimization costs more than it saves | Compare the full workload and retain a per-route fallback with equivalent policy. |
| A diagnosis is mistaken for cause | Return methods, assumptions and limits. Reserve causal claims for separately reviewed designs. |

## 14. Decision and first delivery

Keep DuckDB upstream. Build reusable metric semantics, source contracts,
statistical tools and workload optimization around it. Begin with a direct
reference query, the success-rate fixtures and a shadow AX BI chart. Require
measured parity and an exercised rollback before routing user traffic.

## 15. References

- [AkiDB-A in the release](https://github.com/defai-digital/akidb/blob/v2.4.0/products/akidb-a/README.md) and [platform requirements](agentic-data-platform.md)
- DuckDB [grouping sets](https://duckdb.org/docs/2.0/sql/query_syntax/grouping_sets), [aggregate functions](https://duckdb.org/docs/2.0/sql/functions/aggregates) and [profiling](https://duckdb.org/docs/2.0/dev/profiling)
- DuckDB [workload tuning](https://duckdb.org/docs/2.0/guides/performance/how_to_tune_workloads) and [execution safeguards](https://duckdb.org/docs/2.0/operations_manual/securing_duckdb/overview)
- [dbt Semantic Layer architecture](https://docs.getdbt.com/docs/use-dbt-semantic-layer/sl-architecture) for a comparison of shared metric definitions
