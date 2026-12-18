# ADR-0002 public summary — Agentic analytics over DuckDB

**Decision** · Keep DuckDB as the engine and keep the host's execution
boundary. [ADR-0004](0004-maintained-engine-forks.md) moves the engine
from the upstream release to a maintained fork once it is qualified. Develop metric semantics, source adapters, statistical methods
and typed analysis tools in AkiDB-A. The [PRD](../product/akidb-a-prd.md)
defines the milestones. AkiDB v2.3.0 shipped `compileCountRollup`
as the only packaged analytics entry point.
The [release candidate in v2.4.1](../quality/akidb-a-rc.md) retains the compiler
and supplies two typed query routes, bounded statistics and optional local
acceleration.

## Why this boundary matters

Two agents can run valid SQL and report different success rates. One counts
attempts, the other counts runs. Adding evidence to a join can multiply
the rows again. A single versioned definition must fix what one row means,
which states qualify and which dimensions can be joined without changing
the population. A database execution plan alone cannot choose those rules.

## Request path

For the first success-rate chart, compute the number from complete run
records. Attach permitted citations after counting so a run with two
references still counts once.

```mermaid
flowchart TD
    request["Agent requests a named metric"] --> host["Host checks access and resource limits"]
    host --> plan["AkiDB-A validates metric version, grain and joins"]
    plan -->|SQL and bindings| db["Host executes with DuckDB"]
    facts["Authorized AkiDB-S snapshot or host dataset"] --> db
    db -->|Typed totals| result["AkiDB-A returns the result and source versions"]
    evidence["Authorized AkiDB-R citations"] -.->|Optional evidence by ID| result
```

1. The host resolves the caller and authorizes a registered dataset,
   permitted metrics, columns, row filters and a resource budget.
2. AkiDB-A validates a typed request against the versioned catalog. Reject
   missing joins and ambiguous cardinality. Generate SQL from approved
   expressions and preserve bound values. Keep evidence joins outside the
   aggregate unless their declared cardinality preserves the metric.
3. The host executes the plan on its managed DuckDB connection. The host
   keeps admission, file lifecycle, cancellation and presentation. A local
   SDK can use another host with the same responsibilities.
4. AkiDB-A returns the metric version, units, snapshot positions, method,
   uncertainty where applicable and authorized evidence references with
   the typed rows. Report changes as contributions or associations unless
   a separately validated causal design supports a stronger claim.

The [run route](../development/akidb-a-runs.md) fixes the dataset to
`main.agent_runs`. The host grants one complete snapshot per request. A single statement checks
revisions and aggregates the eligible population. An owner with a tight
memory budget may pin that snapshot for several sequential scans,
partitioned by run ID. Merge exact counts before rounding and discard
all partial results on any failure. This trades extra scans for less
working memory.

The [registered route](../development/akidb-a-catalog.md) starts with
current facts at a declared grain. Only the host registers a model. Each
grant must bind the same immutable object and pin all related tables.
Before applying caller filters, check key uniqueness across the authorized
scope. Allow declared one-to-one and many-to-one lookups within the
workspace. Reject a multiplied fact. Return exact numerics as strings and
divide signed aggregate pairs once, after aggregation. The local CLI
supplies one fixed policy and a read-only owner for one JSON request.

`verifyRunEvidence` verifies metadata, document digests and byte slices
after aggregation. The [local integration example](../development/akidb-a-runs.md#5-check-a-report-across-the-three-components)
shows how the application resolves run membership, snapshot identity and
current document access. An application remains responsible for source
delivery. Each [statistical operator](../development/akidb-a-statistics.md)
accepts a bounded authorized array. Its result describes the method and
assumptions. The host carries the snapshot identity through the analysis.

## Sources and consistency

| Source | Permitted input in the proposed design | What to do on a gap |
| --- | --- | --- |
| AkiDB-S | Approved rows from a committed snapshot or SQLite export. The application opens the working file. | Rebuild from a fresh snapshot when the change history is incomplete. Keep DuckDB away from a live native Turso file. |
| AkiDB-R | Versioned document or entity references and bounded passages from an authorized request. Treat Memory as a separate opt-in source. | Identify unavailable or revoked evidence. Withhold a claim that requires it. Keep top-K matches out of population totals. |
| Files and host datasets | Host-approved Parquet, CSV, JSON or views with declared schema, version and access scope. | Reject changed or incompatible inputs until the owner supplies a validated version. |

Each source gets its own position, timestamp and completeness status.
An explicitly optional citation may be missing from an otherwise complete
metric. Mark that omission. If a request requires aligned sources or a
freshness bound, decline it when the owner cannot demonstrate compliance.
No cross-engine transaction is assumed.

## Reuse, invalidation and recovery

Identify each reusable result by its canonical plan, parameters, grain,
schema, metric and operator versions, source snapshots and correction
revisions, time zone, cutoff, exactness and effective authorization scope.
Recheck current grants on every read. Expire derived copies on revocation,
deletion or correction. Do not use an older result when a required source
is missing.

Only combine compatible queries. Preserve sum and count for a mean and
both totals for a ratio. Exact distinct counts cannot be added across
overlapping sets. Limit grouping combinations before planning. Stage and
validate refreshed outputs, then atomically publish a new local manifest.
If a publication acknowledgement is lost, read back the active manifest
before retrying. Preserve the confirmed, complete version. Quarantine an
ambiguous result and reconcile with its owner. Compare each visible version
with a full rebuild at its own cutoff after cancellation, failure or restart.
Treat cached and materialized results as disposable.

In the candidate, the [runtime](../development/akidb-a-runtime.md)
stores serialized rows within a per-instance byte budget. Reuse requires
an explicit grant from the owner on every call. Keep active slots reserved
until an interrupted owner actually drains. The [refresh store](../development/akidb-a-refresh.md)
uses a private SQLite file for one run chart. It commits contributions,
counts and the current source manifest together. Its creation protocol
requires local hard links. Applications with other storage capabilities
can use the full-snapshot route.

### Reused checks and rollups (1.1)

Two further kinds of reuse follow the same rules. Both need an explicit
`reuse` grant, and `authorize` still runs on every request.

- A [successful snapshot check](../development/akidb-a-runtime.md#reuse-snapshot-checks-11)
  may be reused for the same model, workspace, row constraints, principal,
  policy version, snapshot, source version and data revision. Row constraints
  belong in the identity because uniqueness depends on the rows examined.
  The runtime stores only that the check passed.
- A [rollup](../development/akidb-a-rollups.md) is a disposable table in the
  host's database, named by the same identity. The host builds it in one
  transaction and keeps the receipt. The planner uses it only when it can
  prove the same answer, and otherwise reads the facts.

Both depend on the host to advance the data revision on every change. A host
that cannot promise this omits `reuse` and validates on every query.

## Adoption and alternatives

Keep the current route authoritative during shadow comparisons.
Run the candidate on the same permitted snapshot and compare typed outputs
including NULLs, subtotals, empty input, decimals and 64-bit integers.
Keep a route switch for rollback. A fallback must enforce the same policy
and must never retry a denied request through a less restricted path.

Direct SQL remains useful for trusted host integrations. It is too broad
for an agent tool contract. A second query engine would add an independent
compatibility and maintenance burden. [ADR-0004](0004-maintained-engine-forks.md)
accepts that burden for a maintained DuckDB fork, so an engine defect can be
fixed without waiting for an upstream release. Change an operator in the
fork, or add an extension, only after [profiling](https://duckdb.org/docs/2.0/dev/profiling)
shows that it dominates a representative workload.

### Replacing DuckDB (reviewed for v2.6.3)

On 2026-12-19 the project reconsidered replacing DuckDB with another
embedded engine (DataFusion, Polars, embedded ClickHouse), with
AkiDB-S SQLite or Turso, or with an engine of its own. The decision stands:
keep the pinned upstream DuckDB through the 1.1 stable promotion and adopt
the fork only through the ADR-0004 gates.

- The SDK compiles to DuckDB SQL (`::` casts, `range()`, `date_trunc`,
  `HUGEINT`, `DECIMAL(38, s)`) and decodes DuckDB type names. A different
  engine would need a new compiler and decoder, and new decimal reference
  checks.
- The remaining 1.1 gate is three native 24-hour reports for this engine
  build. A new engine would also restart the reference, rollback and
  scale qualification.
- No recorded miss is attributed to DuckDB itself. The stored-rollup path
  missed its one-million-row p95 target. The fork already carries the
  window and string scan changes that profiling selected.

Reopen the question only on one of these triggers:

- An engine defect fails a release check, and the fork cannot carry the fix
  within the ADR-0004 gates.
- Prebuilt Node binaries or the license stop covering a supported platform,
  and the fork cannot ship them.
- A declared PRD target is missed after rollups and reuse are applied, and a
  candidate engine closes the gap on the same fixture. It must also produce
  identical decimals, NULL placement and rounding against the Python
  references.

See [ADR-0001](0001-agentic-data-platform.md) for the application transaction
and recovery boundaries.
