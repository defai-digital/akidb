# AkiDB product requirements for agentic AI

**Direction** · A unified data platform for agentic AI, with three components
that applications can adopt separately. The integrated workflow below is a
proposal. The [release matrix](../platform/SUPPORT.md#choose-a-package)
describes available packages.

## The problem to solve

A support agent finds the answer to a ticket, sends a reply and stops before
recording success. Its replacement needs to know what the first worker saw,
whether the reply arrived and which work is safe to repeat. An operator
needs to explain the decision and count one resolved ticket even if several
workers attempted it.

Start with one application that owns the local task database. The application
chooses the workers, schedules work, calls tools and enforces access policy.
Deployments that only need SQL, retrieval or reporting must remain usable
without starting the other components.

## What developers can use today

| Need | Available building block | Application responsibility |
| --- | --- | --- |
| Task and session state | [AkiDB-S](../../products/akidb-s/README.md) provides Rust transactions, backups and SQLite interchange. SQLite WAL is the recommended engine; [select MVCC](../adr/0005-akidb-s-engine-selection.md) for measured concurrent independent-row writes. | Define the schema, claim work, save resumable state and decide what to retry. An engine checkpoint deals with database files. |
| Knowledge and citations | [AkiDB-R](../../products/akidb-r/README.md) returns passages and source references in a context pack. | Authorize retrieval, verify sources where supported and retain the versions used for a decision. |
| Long-term memory | The [Memory developer preview](../development/authoritative-memory-preview.md) has a versioned ledger and bounded BM25 recall in one workspace per process. | Opt in explicitly. Memory has separate credentials and retention rules. Its recall path is independent of vector search. |
| Metrics and reports | [AkiDB-A](../../products/akidb-a/README.md) generates DuckDB count rollups. The [candidate](../quality/akidb-a-1.1-rc.md) also supports registered metrics, run histories, profiles, statistics and evidence checks. | Authorize a complete snapshot, model and budget. Supply the DuckDB executor or use the [local runner](../development/akidb-a-catalog.md). |

[AkiDB v2.5.0](https://github.com/defai-digital/akidb/releases/tag/v2.5.0)
contains the [AkiDB-S 1.0.1 Rust library](../../products/akidb-s/GA.md)
and the [AkiDB-A 1.1.0-rc.1 SDK and CLI](../../products/akidb-a/README.md).
The Python and TypeScript clients in `sdks/` target
AkiDB-R.

In this checkout, the [three-component example](../development/akidb-a-runs.md#5-check-a-report-across-the-three-components)
checks a small part of the workflow. A host stages authorized, committed
S facts for A and validates two R references separately. The two data
sources keep independent observation times and version identifiers.

## First planned workflow

1. **Claim a task.** Competing workers try to claim the same task. Only
   the winning worker can advance it. Record the worker, attempt, lease
   version and next safe step in the same local commit as the audit event.
2. **Record the evidence.** Store the cited source version and passage
   reference with the decision. Keep sensitive content at its owner. If a
   source changes or access is withdrawn, show that status during review.
3. **Resume safely.** Persist a stable operation ID before sending the reply.
   If the outcome is unknown, look it up at the destination. Escalate when
   it cannot be resolved. A replacement worker must never infer failure from
   a missing local acknowledgement.
4. **Explain and count.** Show the attempts, evidence, effect and any later
   correction in order. Count the resolved ticket once. Report attempts
   separately and show the latest included event position.

The [architecture decision](../adr/0001-agentic-data-platform.md) describes
the proposed identifiers, transaction boundaries and recovery rules.

## Acceptance criteria

| Milestone | Evidence required before claiming it |
| --- | --- |
| Recoverable local tasks | Race at least eight workers for one task, then expire the lease and restart the application. Exactly one claim wins per lease. A stale conditional update of that task row changes zero rows. A rollback leaves state, audit and delivery unchanged. Check SQLite WAL and both MVCC policies, with and without foreign keys. |
| Decisions spanning several rows | Have all participating writers reserve the writer before reading. Race two updates that would jointly break an invariant. Require the second decision to observe the first commit or retry. Test ordinary MVCC separately for snapshot write skew. |
| Concurrent independent work | Publish throughput, conflict counts and tail latency for independent tasks and a shared task. Include writer counts, schema, durability, retry policy and hardware. Measure serialized foreign key workloads separately. |
| Traceable decisions | Resolve every allowed citation to the recorded version or show why it is unavailable. Test a changed document, a revoked grant and a deleted memory. Never return another workspace's content. |
| Reliable delivery | Stop the application before and after each external request and acknowledgement. Replay duplicates and gaps. A confirmed reply appears once. An unresolved effect stays blocked for review. |
| Reproducible reports | With duplicate, delayed and reordered events, compare counts with the source at the same cutoff. Check empty input, real NULLs, retries, corrections and workspace separation. |
| Integrated developer experience | Ship an example and a documented SDK with shared identifiers, permission checks, explicit errors and supported component versions. Run it in a real consumer and test upgrades and independent installation. |
| Coordinated recovery | Restore an older backup with delivery paused. Prove that revoked access, expired leases and completed external work cannot be revived. Reconcile the owners and rebuild reports before reopening. |

## Priorities after v2.6.3

Deepen integration through the boundaries in ADR-0001 and ADR-0002. Do not
replace them with a shared query layer.

| Priority | Work | Status |
| --- | --- | --- |
| P0 | Promote AkiDB-A 1.1 to stable. Collect three native 24-hour reports and meet the noisy seasonal detection targets. | Open. The soak runner passes its smoke check, but the 24-hour reports need macOS, Ubuntu and Windows machines. The meter targets now apply to effects of at least four noise standard deviations, because even an oracle reaches only about 66% recall once 2-sigma spikes count. Within that scope the [synthetic noise evaluation](../quality/akidb-a-noise-evaluation.md) meets 85% precision on held-out series but reaches 60.55% recall against the 80% target. Short histories limit the current detector. See the [qualification plan](akidb-a-prd.md#next-qualification-work). |
| P0 | Ship the shared task protocol from ADR-0001. | In preview as `akidb_s::tasks`, with a local delivery dispatcher, pause control and a recovery fence on SQLite WAL, and `akidb_s::tasks::mvcc` for managed Turso MVCC. [ADR-0006](../adr/0006-cross-component-task-sdk.md) adds previews of the cross-component pieces: a shared delivery envelope, the AkiDB-A task feed (`openTaskFeed`), the AkiDB-R adapter and recovery manifest v1 (`crates/task-delivery`), and a recovery generation and write epoch kept outside AkiDB-S backups. |
| P0 | Keep AkiDB-A evidence and replay receipts in a host-owned store such as AkiDB-S. | AkiDB-A can export a signed receipt, and a later process can import it for replay or evidence lookup. |
| P1 | Add an AkiDB-S snapshot source adapter for AkiDB-A. AkiDB-A reads verified snapshots, never live files. | `stageAkidbSSnapshot` stages registered SELECTs from an offline AkiDB-S backup or export into the host's DuckDB connection. It refuses live WAL files. |
| P1 | Add incremental refresh (A14), comparing each result to a full rebuild. | `openRunMaterialization` covers run metrics and `openMetricMaterialization` covers registered count, sum, average and ratio-of-sums metrics on fact-table dimensions. Set `verify_every` to compare incremental refreshes with a full rebuild at run time. Distinct counts, extremes, window metrics and relationship dimensions are not incremental. |
| P1 | Let diagnosis choose adaptively among the dimensions the host authorizes. | `dimension_order: 'adaptive'` chooses each level from the authorized dimensions by the largest leading contribution. Results carry `ADAPTIVE_SELECTION` because the path was chosen from the data. |
| P2 | Forecasting and scenario analysis. | `backtestForecast` previews A16: rolling-origin backtests of naive, seasonal and drift baselines with empirical prediction intervals and a leakage check. Model-based forecasts and scenario analysis remain open. Results remain associations unless a validated causal design supports a stronger claim. |

These require a new ADR before any work: a connector that reads live
AkiDB-S or AkiDB-R files, a router that chooses between transactional and
analytical engines automatically, and positioning AkiDB as an HTAP database.
Each would hide which owner and cutoff produced an answer.

## Later work and limits

Prioritize the recoverable task and evidence trail before expanding the SDK.
Evaluate AX Code and AutomatosX as consumers. The [AkiDB-A requirements](akidb-a-prd.md)
start with a versioned definition of run success rate. Cost reporting
requires authorized usage records, units, pricing versions and a rule for
attributing retries. A count of runs alone cannot establish cost.

Keep workflow scheduling, model execution and external tool permissions with
the host application. The design excludes a shared storage kernel,
distributed SQL and a transaction spanning all three components. AkiDB-S
can reach its own Rust release milestones independently of this roadmap.
