# Incremental run metrics in AkiDB-A

A host can maintain a local chart of `run_count` and `success_rate` over
the [v1 run catalog](akidb-a-runs.md). `openRunMaterialization` is a
development API for Node.js 24 or later. The application supplies the
authorized history. AkiDB-A maintains integer counts for each detail
group and prefix subtotal, then applies the same ordering and decimal
rounding as `analyzeRuns`. There is no change collector or background job.

## Try a correction

Run this ES module from `products/akidb-a` with `node --input-type=module`
on standard input. The fixture represents one trusted application user.
The second delivery corrects a successful run to a failure.

```js
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRunMaterialization } from 'akidb-a';

const request = {
  dataset: 'agent_runs', metrics: ['run_count', 'success_rate'], group_by: ['model_id'],
  period: { start: '2026-11-01', end_exclusive: '2026-12-01', timezone: 'UTC' },
  mode: 'exact', budget: { max_rows: 100, timeout_ms: 5000 },
};
const history = [{
  workspace_id: 'cedar', run_id: 'r1', revision: 1n, agent_id: 'agent', model_id: 'A',
  completed_at: '2026-11-01T12:00:00Z', outcome: 'succeeded',
}];
function authorize() {
  const rows = history.slice();
  const position = BigInt(rows.length);
  const target = {
    source_id: 'app-runs-v1', workspace_id: 'cedar', snapshot_id: 'v' + position,
    version: 1, complete: true, cutoff_revision: rows.at(-1).revision, position,
  };
  return {
    workspace_id: target.workspace_id, principal_id: 'reader', policy_version: 'p1',
    source_id: target.source_id, metrics: request.metrics, dimensions: request.group_by,
    budget: { ...request.budget, max_bytes: 65536 },
    snapshot: {
      id: target.snapshot_id, observed_at: '2026-12-01T01:00:00Z',
      cutoff_revision: target.cutoff_revision, position, complete: true,
    },
    readSnapshot: () => ({ ...target, rows, row_count: BigInt(rows.length) }),
    readChanges(from) {
      if (from.position + 1n !== position || from.id !== 'v' + from.position) return null;
      return {
        ...target, after: from.position, from_snapshot_id: from.id,
        row_count: 1n, rows: [{ ...rows.at(-1), position }],
      };
    },
  };
}

const directory = await mkdtemp(join(tmpdir(), 'akidb-a-'));
let chart;
try {
  chart = await openRunMaterialization({ filename: join(directory, 'runs.sqlite'), request, authorize });
  console.log((await chart.refresh()).method); // snapshot
  history.push({ ...history[0], revision: 2n, outcome: 'failed' });
  console.log((await chart.refresh()).method); // incremental
  console.log((await chart.read()).rows); // A, run_count "1", success_rate "0.00000000"
} finally {
  chart?.close();
  await rm(directory, { recursive: true, force: true });
}
```

## Authorize a complete source

The host owns the absolute file path, principal, policy, workspace, source
and callbacks in the [TypeScript contract](../../products/akidb-a/refresh.d.mts).
Keep all of these outside the agent's request. A caller supplies only the
exact `RunRequest` supported by `analyzeRuns`. Keep one file per chart.

* `authorize(plan, signal, operation)` runs on every `read` and `refresh`
  and again before a changed result is published. Check the current
  caller, period, allowed metrics, dimensions, row filters and budget.
  Return `null` on denial. Bind the callbacks to the same complete,
  immutable snapshot and release source resources on cancellation.
* Change `policy_version` when effective permissions change, including
  revocation and regrant. Change `source_id` when the source, schema or
  sequence of deliveries is replaced or reset. A different principal,
  workspace, policy, source, plan or catalog version requires a full
  snapshot before the new result is visible.
* Use a new public `snapshot.id` for every change, including a correction
  or deletion that leaves the cutoff unchanged. Keep the observation time
  stable for that ID. The host must be able to certify completeness.
  Reusing an ID for changed data can make a stale answer indistinguishable
  from a current one. Keep credentials and private IDs out of public
  snapshot metadata.
* Keep the cutoff and delivery position monotonic within one source.
  Use nonnegative signed 64-bit `bigint` values for positions, counts and
  revisions. The **position** orders deliveries. The **revision** selects
  the latest state of a particular run. Late deliveries can carry older
  revisions. A higher revision supersedes the old state even when the new
  state falls outside the reporting period.

## Supply snapshots and changes

`readSnapshot(signal)` supplies the complete authorized history at the
cutoff, including superseded revisions, ineligible states and tombstones.
Send only the authorized workspace. Each event carries `workspace_id`,
`run_id` and `revision`. A state also carries `agent_id`, `model_id`,
`completed_at` and `outcome`, with explicit `null` values for missing fields.
Use UTC timestamps such as `2026-11-30 23:59:59.999999` or
`2026-11-30T23:59:59Z`. Terminal outcomes require a timestamp. Each text
field in a state or run ID is limited to 65,536 UTF-16 code units.

Delete a run with a higher revision and `deleted: true` in place of the
four state fields. Delivering the same revision again is harmless if its
content agrees. Conflicting revisions fail the refresh even when a newer
state or a tombstone already exists. Retain the deletion in the source
history so late deliveries cannot resurrect a deleted run.

During a full rebuild for the same authorized history, AkiDB-A compares
every previously published revision with the incoming snapshot. Omitting
a known revision, including a deletion, returns `INCOMPLETE_SOURCE`.
Changing its payload returns `CONFLICTING_REVISION`. Both leave the last
committed state intact. Reordering and exact repeats are allowed. This
check needs temporary memory proportional to the prior revision history.
The host remains responsible for the completeness of the first snapshot
and any history the chart has never observed.

`readChanges(from, signal)` is optional. Return all newly visible events
in delivery order, starting at `from.position + 1n` and ending at the
target position. Include rows that became visible when the cutoff advanced.
Each change carries its own `position`. If the source cannot certify that
coverage, return `null` or `{ complete: false }`. AkiDB-A checks the source,
workspace, dataset version, cutoff, snapshot IDs, positions and declared
event count. A gap triggers a full rebuild in the same transaction.
An incomplete full snapshot fails the operation. Invalid events, conflicting
revisions, authorization failures and thrown source errors fail directly.

For either callback, `rows` may be an array or an asynchronous sequence of
nonempty pages. Use pages to bound source memory. The host must validate
its upstream source. No local algorithm can detect a silently omitted
event when a feed declares a consistent count and uninterrupted positions;
`verify_every` detects it at the cost of a full rebuild.

## Verify incremental results

Set `verify_every` to a safe integer greater than zero to compare
incremental refreshes with a full rebuild. The default `0` disables the
check. Other invalid values return `INVALID_REQUEST`. The handle counts
successful incremental publications since the last verified or
full-snapshot publication. When the refresh being performed would be
the N-th, AkiDB-A verifies it, so `1` verifies every incremental
refresh. The counter lives in memory for the handle. It resets on open,
on a verified publication, on a full `snapshot` publication and on
`clear()`. Reopening the file starts at zero.

A verified refresh reads the snapshot and rebuilds the chart inside the
same transaction. It therefore costs a full snapshot read and rebuild in
addition to the incremental work. The snapshot must describe the same
target. Every revision the incremental path ingested must also appear in
the snapshot, with the same payload. The rebuilt counts and finalized
rows must equal the incremental result. A different target or a missing
revision returns `INCOMPLETE_SOURCE`; a different payload returns
`CONFLICTING_REVISION`; different counts return `INVALID_RESULT`. Other
input and limit errors remain unchanged. A failed verification rolls
back and leaves the last committed publication intact. Verified results
keep `method: 'incremental'` and include `verified: true`; unverified
results omit that field. A refresh that already falls back to a full
rebuild is not rebuilt twice.

## Reopen, retry and discard

`read()` returns only a matching, currently authorized snapshot. A newer
target returns `INCOMPLETE_SOURCE` until `refresh()` succeeds. Results
include the metric versions, source metadata and decimal delivery position.
The `method` field distinguishes `snapshot`, `incremental` and `current`.

A local SQLite transaction publishes revision fingerprints, latest
contributions, group counts and a manifest together. The manifest digest
covers the authorized scope, position, snapshot metadata and ordered counts.
On a lost acknowledgement, reopen the file and call `refresh()` with the
same grant. A committed result returns `current` without consuming events
again. An interrupted transaction rolls back and the next refresh can
resume from the previous publication. Investigate an integrity failure
before rebuilding from the authoritative source.

* Use a private local directory on a filesystem supporting SQLite locking
  and hard links. The first open publishes a committed file without
  overwriting an existing path. A crash before publication can leave an
  unreferenced `.akidb-a-<uuid>.init` file and its journal. Remove abandoned
  staging files only when all owners have stopped. Reopening finishes an
  interrupted unlink of a published staging file.
* The file holds private derived data, including group labels and
  fingerprints. Protect it and its journals as sensitive application
  files. Hashes provide no encryption or malicious tamper resistance.
  On revocation, deny access immediately and have the host call `clear()`
  to discard retained state. This is logical deletion. Enforce any
  secure erasure and backup retention requirements at the storage layer.
* Allow one operation per handle at a time. A busy writer or an overlapping
  call can fail with `OWNER_BUSY`. Close after pending calls settle.
  `read(signal)` and `refresh(signal)` share the request timeout across
  authorization, ingestion and result checks. The SQLite calls are
  synchronous. Run large jobs in a dedicated worker and ensure host reads
  honor the signal. An in-progress filesystem operation can delay cancellation.
* `max_events` defaults to 1,000,000 per feed. `max_storage_bytes` defaults
  to 64 MiB and limits the main database file. Reserve additional space
  for journals. Historical revision fingerprints grow with unique deliveries.
  Size the store for retention and rebuilds. Never discard tombstones or
  conflict history to force a refresh under the limit.

## Registered additive metrics

`openMetricMaterialization` applies the same refresh contract to one exact
`analyze` request over a registered dataset. The host supplies `model`,
`request`, and `authorize(plan, signal, operation)`. The grant matches run
refresh plus the dataset policy: `dataset`, `workspace_id`, `principal_id`,
`policy_version`, `source_id`, `metrics`, `dimensions`, `constraints`,
`budget`, `snapshot`, and `readSnapshot`/`readChanges`.

Supported metrics are `count`, `sum` with an optional fixed `filter`, `avg`
and `ratio_of_sums`, because their values decompose into additive integer
counts and sums. Supported grouping dimensions are only those on fact
columns, including `day` and `month` buckets. Request `filters`, `rollup`
and `cube` grouping and row `constraints` are applied before a fact
contributes. Other cases return `INVALID_REQUEST`: `count_distinct`, `min`,
`max`, `ratio`, `derived`, `cumulative` and `prior_period` are not additive,
and relationship dimensions depend on changes in another table. Dimensions
bucketed by `week`, `quarter` or `year` are also refused.

An event carries every grain column, `revision` as a nonnegative `bigint`,
and either every fact column the request needs (including constraint
columns) or only the grain columns, `revision` and `deleted: true`. Values
follow the declared column types: exact text for decimals and timestamps,
and bigint, exact integer text or safe integers for integer columns. Feeds
use the model `version`. The highest revision wins, a late lower revision is
ignored, a repeated revision must have the same normalized payload or fails
`CONFLICTING_REVISION`, and tombstones remain in history. Changing
`source_id` or `policy_version` rotates scope and requires a full snapshot.

A fact that fails any row constraint in the grant contributes nothing,
matching the catalog query's row filter. A higher revision can restore it.
Results carry the same `rows`, `schema`, `source` and `groups_evaluated` as
`analyze` for the same request, plus the refresh `method`, `position` and
`metric_versions`.

## Feed a materialization from task deliveries

`openTaskFeed` keeps the AkiDB-A side of an
[ADR-0006](../adr/0006-cross-component-task-sdk.md) task delivery. It opens
a private node:sqlite file with the same safety checks as a materialization
store. The file is bound for life to the workspace, destination and
`source_id` it was created with; opening it with others fails with
`INVALID_REQUEST`. The host supplies
`decode(payload)`, which turns a stored payload into one materialization
event with a `bigint` `revision`.

`envelopeDigests(envelope)` computes `payload_sha256`, `envelope_sha256` and
`document_id` from the [envelope v1](task-envelope.md) fields.
`deliver(envelope)` validates every field and the feed scope (`task_id`,
`operation_id` and `event_id` must be nonempty), then appends
the payload at the next contiguous position under `operation_id`. A repeat
with the same envelope digest returns `delivered` with the original position
and appends nothing; a repeat with a different digest returns `conflict` and
appends nothing. A payload that fails `decode`, or decodes to an event for another
workspace, returns `INVALID_SOURCE` and stores nothing. `lookup(operation_id, envelope_sha256?)` answers from the
stored delivery state.

`head()` returns the current `position`, the highest `cutoff_revision` and
the `snapshot_id` `task-feed-<nonce>-<position>`. The nonce is fixed when the
file is created, so a rebuilt file never reuses an earlier snapshot ID. A
materialization reading a rebuilt file therefore rebuilds from a full
snapshot. That rebuild must still contain every event it published before;
if the new file lost one, refresh fails with `INCOMPLETE_SOURCE`. `readSnapshot()` and
`readChanges(from)` return the feed objects the run and metric
materializations accept, read in one transaction. Rows are decoded events
with a `position`. A change feed starts `after` `from.position` and carries
`from_snapshot_id`; an offset that this feed did not publish returns `null`,
so the materialization falls back to a full snapshot. Use the feed's
`head()` as the grant `snapshot` and its `readSnapshot` and `readChanges` as
the grant callbacks.

## Verification

From a checkout with the locked development dependencies installed, run

```sh
cd products/akidb-a
node --test test/refresh.test.mjs test/refresh-duckdb.test.mjs
```

The [recovery tests](../../products/akidb-a/test/refresh.test.mjs) interrupt
creation and refresh in child processes. The
[differential test](../../products/akidb-a/test/refresh-duckdb.test.mjs)
checks three chart plans at the empty prefix and after each of 62 synthetic
deliveries against both a reverse-order full rebuild and a DuckDB
`analyzeRuns` query. These checks cover process exits and synthetic input.
Power-loss qualification, network filesystems and live source integration
remain outside that evidence.
