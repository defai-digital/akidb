# AkiDB-A run metrics for host applications

**1.0.0-rc.4** · Evaluate two versioned metrics and an exact
profile on a local DuckDB snapshot. The [runnable example](../../products/akidb-a/examples/agent-runs.mjs)
creates a disposable file and a read-only connection. [AkiDB v2.3.0](https://github.com/defai-digital/akidb/releases/tag/v2.3.0)
contains the earlier count compiler.

## 1. Register a complete snapshot

The application supplies `main.agent_runs` as a table or view. Project these
columns using the indicated DuckDB types. A revision represents a complete
run state. An attempt can change the state of a run without changing its ID.

```sql
CREATE TABLE main.agent_runs (
  workspace_id VARCHAR NOT NULL,
  run_id       VARCHAR NOT NULL,
  revision     BIGINT NOT NULL,
  agent_id     VARCHAR,
  model_id     VARCHAR,
  completed_at TIMESTAMP,
  outcome      VARCHAR
);
```

Use case-sensitive IDs, a nonempty run ID and a nonnegative revision in a
common ordering for the workspace. Duplicate deliveries retain the original
revision. The host must supply all states needed to resolve each authorized
run at the cutoff. A permission filter that hides a correction but leaves
its prior state visible can revive an obsolete result. Authorize whole
runs, including their revisions, or provide an equivalent validated view.
Do not restrict the view to the requested completion period.

The SDK uses binary comparisons and rejects differing payloads for the same
visible `(workspace_id, run_id, revision)`, even for an older revision.
The greatest visible revision wins. A final `succeeded` or `failed` state
needs a finite UTC completion timestamp. Other states, including NULL, do
not qualify. Store timestamps as UTC without a zone. Convert zoned sources
before registering the view. Dates use an inclusive start and exclusive
end. A run corrected into another month leaves the earlier report.

## 2. Authorize every read

Only the [request](../product/akidb-a-prd.md#8-proposed-agent-interface)
comes from the agent. Pass the host separately. The host authenticates the
caller, checks the operation, period, row and column policies, and supplies
the owner bound to that snapshot. Return `null` to deny access. A grant
has the following shape in JavaScript.

```js
const grant = {
  workspace_id: 'cedar',
  metrics: ['success_rate', 'run_count'],
  dimensions: ['model_id', 'day'],
  snapshot: {
    id: 'runs-v8', observed_at: '2026-12-01T01:00:00Z',
    cutoff_revision: 8n, complete: true,
  },
  budget: { timeout_ms: 5000, max_rows: 100, max_bytes: 65536 },
  read, // async (sql, bindings, signal) => array of complete row objects
};
```

| Host responsibility | SDK check |
| --- | --- |
| Resolve the current principal, allowed source and policy. Bind `read` to the same immutable snapshot and keep it available through the last read. | Calls `authorize(plan, signal, operation)` once per invocation. Checks every requested metric and dimension. [Cache reuse](akidb-a-runtime.md) requires a runtime and an explicit grant. |
| Provide a public snapshot ID and UTC observation time. Preserve BIGINT as JavaScript `bigint` for bindings and results. | Rejects incomplete manifests, invalid cutoffs, incompatible inputs and truncated results. Returns source identity, position, observation time and metric versions. |
| Restrict the connection to reads on authorized data. Enforce file, network, thread, memory, queue, spill and Arrow transfer limits. | Generates fixed-relation SQL with bound values. Rejects unknown JSON fields, dimensions, metrics, non-UTC periods and unsupported modes. The trusted `compileCountRollup` API must stay outside agent tools. |
| Abort the underlying statement when the signal fires. Drain or close the connection before reuse. | Applies one deadline to authorization and all reads and discards late replies. Caller cancellation uses `host.signal`. The SDK cannot stop a non-cooperative host. |
| Bound output and intermediate allocations in the owner. | Request limits are 1–10,000 rows and 1–60,000 ms, subject to the narrower grant. Checks combined row count and UTF-8 JSON bytes of the entire response. A byte limit on the response cannot cap engine working memory. |

The frozen plan contains a normalized grouping request. For `profile` the
plan requests exactly `run_count` grouped by the requested field. The host
can authorize `profile` separately from `analyze`. Its permission must cover
every key in that distribution. Never put private paths, access tokens, or
other secrets into public snapshot IDs.

## 3. Interpret the response

See the [SDK types](../../products/akidb-a/index.d.mts) for the exact fields.
`agentRuns` is the immutable v1 description. Each answer includes a query
ID, validated plan without SQL or bindings, schema, source manifest,
partition count, exactness, elapsed time, cache status, rows and warnings.

- `run_count` counts eligible runs. `success_rate` divides succeeded runs
  by eligible runs. The SDK adds exact integers, then rounds the fraction
  once to eight places using ties to even. JSON represents counts and
  decimals as strings. A zero denominator gives `null`.
- `group_by` accepts an ordered subset of `agent_id`, `model_id` and `day`.
  An empty list gives one total. With dimensions and no eligible runs,
  a detail-only request returns no rows. `rollup: true` adds prefix
  subtotals and a grand total. In `grouping_id`, bit zero represents the
  last dimension. A set bit identifies a key removed for a subtotal.
  Real NULLs keep their bit clear. For two keys the levels are `"0"`,
  `"1"` and `"3"`. The result orders levels first and keys ascending,
  with NULLs last.
- `profileRuns` returns one frequency row per distinct value, including
  missing values. `profile.distinct` counts non-NULL keys. For `day`, the
  range and quartiles use the full eligible population, weighting each
  date by its run count. The nearest rank is `ceil(p × n)`. Categorical
  keys have no numeric range or quantiles. Empty and entirely missing
  inputs produce warnings. There is no sampling or statistical inference.
- References stay separate from the measured population. This SDK returns
  an empty evidence list. A retrieval top-K cannot establish a total.

`AnalysisError.code` distinguishes invalid requests, unknown metrics or
dimensions, denied access, incomplete or invalid input, conflicting
revisions, exhausted limits, cancellation, timeout, invalid results and
execution failure. A failure returns no partial chart. Never retry a denial
through another path.

When an owner declines a read with `BUSY` or `OWNER_BUSY`, the SDK returns
`OWNER_BUSY` and discards the underlying message. This includes a local
connection still draining a cancelled read. The host can bound its queue
or offer a new request later. An owner
`CAPACITY` error maps to `LIMIT_EXCEEDED`. A failed authorization always
denies access, even if the policy service was busy. The SDK never retries
or resumes a partial result. A new invocation starts with fresh authorization.

## 4. Work within an owner memory limit

The default is one statement. When a complete run history does not fit in
memory, the **host** can set `run_partitions` on the grant to an integer
from 1 to 64. Pin an immutable snapshot first. The SDK scans it once per
partition, hashing on run ID so duplicate deliveries and every revision
of one run stay together. It merges integer counts by grouping level and
key before division. All batches share one deadline and output limit.
Additional scans cost time. A single very large run or a skewed partition
can still exhaust memory. There is no automatic retry.

On 16 December 2026 (Tokyo), a local Apple M5 Max with DuckDB 2.0.0,
two threads, a 128 MiB engine budget and spill disabled could process one
million simple run states in a single pass. Two million exhausted that
budget. The [scale check](../../products/akidb-a/bench/runs.mjs) used 16
partitions. Direct reads matched independent
counts on these synthetic inputs.

| Deliveries | Visible runs | Success rate | Input pattern |
| ---: | ---: | ---: | --- |
| 10,000,000 | 10,000,000 | `"0.66666660"` | One delivery per run |
| 10,000,000 | 2,500,000 | `"0.66666640"` | Earlier failure, final delivery, duplicate, later state beyond the cutoff |

```sh
cd products/akidb-a
npm ci --ignore-scripts
npm run check:scale -- --full
```

This is a correctness check. The [M0 timings](../quality/akidb-a-counts.md)
measure raw count rollups only. Neither test certifies an entire platform
or a production dashboard.

For smaller adversarial histories, run `npm run test:reference` in the
package directory with Python 3 installed. The [independent reference](../../products/akidb-a/test/support/history.py)
resolves the latest revision in a dictionary, rounds ratios with `Decimal`
and selects quartiles from individual observations. It checks all grouping
orders, both metric orders and subsets, eight cutoffs, and profiles of
each dimension.

## 5. Check a report across the three components

The [platform example](../../products/akidb-a/examples/platform.mjs) exercises
the actual AkiDB-R CLI, AkiDB-S APIs and DuckDB. On macOS or Ubuntu use
Node.js 24 or later, Python 3, Rust and the [AkiDB-R build prerequisites](../../CONTRIBUTING.md#build-and-test).
From the repository root run the following commands.

```sh
cargo build --locked -p akidb-cli
npm --prefix products/akidb-a ci --ignore-scripts
npm --prefix products/akidb-a run example:platform
```

To use an existing CLI, append `-- --binary /absolute/path/to/akidb`
to the final command.

1. The [onboarding check](../../scripts/qa_adoption.py) starts an isolated
   AkiDB-R process and a deterministic local embedding stub. Two BM25
   searches return different passages from the [synthetic runbook](../../contracts/fixtures/adoption/documents/runbook.md).
   The CLI verifies both. The example keeps only IDs, version hashes,
   observation time, byte ranges and content hashes. This checks retrieval
   integration without measuring embedding quality.
2. The [Rust producer](../../products/akidb-s/examples/analytics_snapshot.rs)
   commits two references with run 1. Run 2 succeeds on retry and the
   retry is delivered twice. A rolled-back run and rows from a different
   workspace are excluded. The producer verifies a SQLite backup and a
   separate SQLite export from a private Turso copy with a later revision.
   Only permitted rows from those snapshots leave the producer.
3. The application stages the complete run histories in disposable DuckDB
   files with bound values. Both snapshots must produce **two successes
   in ten runs**. The application calls `analyzeRunsWithEvidence` to verify
   the chart and two citations in one operation. Removing the cited run,
   revoking access or changing a document blocks the entire report.

The report identifies each fact snapshot by a hash of its authorized
export. References carry their own observation time. `common_cutoff: false`
means the host cannot use this example to support a claim requiring one
shared instant across S and R. The two citations explain a run. They do
not change the measured population. The example uses a fixed synthetic
reader and single document. Production applications must provide current
permissions and an authoritative mapping between their runs and documents.

The synthetic producer stores the certified UTC coverage, observation
time and revision in the same transaction as the final run update. Both
readers verify that the marker matches the maximum committed revision in
the authorized workspace. An export retains its original timestamp through
backup and transfer. Row dates alone cannot establish full coverage.

Before staging the chart, the [example host](../../products/akidb-a/examples/platform-freshness.mjs)
checks the requested period against the producer's coverage. It measures
the age of each source at one report time after export and records both ages
in nanoseconds. The example rejects future observations and those older than
five minutes. The SDK independently checks the gap between observations,
since two stale sources can agree on the time. For historical reruns,
authorize both sources again and use the intended historical as-of time.

## 6. Verify references through your host

Use the [evidence contract](../../products/akidb-a/evidence.d.mts) with
`verifyRunEvidence({ fact_snapshot_id, references }, host)`. The host
authorizes each request and supplies two observed manifests, a workspace
and a `resolve(reference, signal)` method. Resolve only an authorized run
in that fact snapshot and the exact reference recorded for it. Return
`{ reference, document }` with current document bytes, or `null` to deny.
Give the verifier an abort signal when an upstream source has a deadline.
Standalone verification also has its own deadline: the optional request
field `timeout_ms`, from 1 to 60,000 ms, defaults to 60,000 ms and rejects
with `TIMEOUT`. `analyzeRunsWithEvidence` rejects that field because the
chart budget bounds the combined call.

The SDK accepts 1–32 distinct run, document and chunk triples. Offsets are
zero-based byte positions with an exclusive end. The full SHA-256 digest
must equal `document_version` and the exact slice digest must equal
`content_hash`. Each slice is at most 256 KiB. Full documents count toward
a combined 64 MiB limit on every resolution, including repeated documents.
Failure rejects the evidence set. The host decides whether a chart can be
presented without that evidence. Results carry validated references and the
two observations, without document contents. A signed `gap_ns` string
reports retrieval time minus fact observation time. A negative value means
retrieval was observed earlier. That gap cannot establish shared consistency.

## 7. Require a citation to belong to a chart

In this checkout, use `analyzeRunsWithEvidence` when the chart and
citations must pass together. The application supplies two trusted
authorizers. It stages a complete, immutable fact snapshot before invoking
the SDK and binds document access to the same caller and workspace.

```js
const { chart, evidence, manifest } = await analyzeRunsWithEvidence({
  request,
  evidence: { fact_snapshot_id: snapshot.id, references },
}, {
  max_gap_ms: 300_000,
  authorize: authorizeChart,
  authorizeEvidence: authorizeDocuments,
  signal,
});
```

The chart grant is the ordinary `RunGrant`. The document grant extends
`EvidenceGrant` with a required `facts.cutoff_revision` as a bigint.
Its workspace, complete fact snapshot, observation timestamp, version and
cutoff must match the chart grant. The SDK compares the absolute
observation gap in nanoseconds to the host's nonnegative integer
millisecond limit. The limit includes equality in either direction.

Each partition counts distinct requested IDs among the latest eligible
runs under the authorized cutoff. One run can have many references. The
chart aggregates those runs before document resolution, so citations
cannot change the measured population. The resolver must return each
authorized reference exactly as recorded in that fact snapshot and the
complete current bytes of its document. A missing, revoked, out-of-period
or nonterminal run prevents publication. The SDK never returns the bytes.

This operation uses normal runtime admission with result reuse disabled.
Both authorities, SQL reads, document lookups and serialization share
one deadline. The byte budget applies to the entire response. A cancellation,
timeout or invalid reference produces no partial chart.

The manifest declares the `run_id` relationship as `one_to_many`, includes
the exact decimal cutoff string, and always reports `common_cutoff: false`.
The query fingerprint binds the plan, workspace, partitions, sources,
freshness policy and requested references. The result fingerprint also
binds chart data and evidence. Volatile query ID, timing and cache status
are excluded. Recheck both grants on each call. A matching fingerprint
does not certify authorization or provide a transaction across engines.
