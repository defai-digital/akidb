# ADR-0001 public summary — One platform with independent data owners

**Accepted decision** · Keep three independently deployable components.
Unify how an application follows a task across them. The proposed integration
protocol below has yet to ship as a cross-component SDK. Its AkiDB-S slice
is in preview as
[`akidb_s::tasks`](../../products/akidb-s/README.md#task-protocol-preview):
fenced transitions and delivery records on SQLite WAL and managed MVCC, and
a local dispatcher and recovery fence on SQLite WAL. See the [product requirements](../product/agentic-data-platform.md)
for the use case and acceptance tests.

## Context and decision

A worker needs a synchronous answer when it claims a task. Retrieval can
wait for a published version. A dashboard can use an older snapshot if it
shows the cutoff. Putting these operations in one transaction would make
local work depend on every service and still leave external effects such as
sending a reply outside the transaction.

| Current boundary | Authority | What can be rebuilt |
| --- | --- | --- |
| [AkiDB-S](../../products/akidb-s/README.md) | The host owns its local SQL tables and their backups. One process may use several connections. | With the 1.0 source the application can restore a verified snapshot to a new path and reconcile later activity. |
| [AkiDB-R standalone](../../products/akidb-r/README.md#two-ways-the-data-lives) | Local RocksDB holds the writable retrieval records. The optional Memory preview has its own ledger. | Retrieval indexes derive from their records. Memory projections derive from the retained ledger. |
| [AkiDB-R published knowledge](../architecture/knowledge-serving.md) | AX Fabric and SeaweedFS own source artifacts. PostgreSQL coordinates publication, activation and progress. | Replicas can rebuild local indexes from the published data. |
| [AkiDB-A](../../products/akidb-a/README.md) | The host authorizes the input, supplies DuckDB and owns the resulting data. | Regenerate a report from the same input snapshot and query. |

The components keep separate APIs, versions and file formats. The AkiDB-R
SQL metadata adapter belongs to retrieval. Its distributed publication
authority remains PostgreSQL. The proposed SDK would coordinate calls and
expose progress and errors while preserving these boundaries.
The [analytics decision](0002-agentic-analytics.md) covers metric definitions,
host authorization and the role of DuckDB.

## Proposed integration protocol

### Identify the work

Scope records by `workspace_id`. Authenticate the caller and authorize each
operation at its destination. A matching ID alone conveys no permission.

| Identifier | Meaning |
| --- | --- |
| `agent_id`, `session_id` | Acting agent and conversation. Record the authenticated principal separately. |
| `task_id`, `run_id`, `attempt_id` | A task can have several runs. A retry keeps the run ID and gets a new attempt ID. |
| `operation_id` | Stable key for one intended external effect across retries and takeovers. A distinct effect gets a new key. |
| `event_id`, `sequence` | Deduplicate deliveries by event ID. Order state transitions by sequence within the run. |

### Commit a transition

Use a conditional update against the expected task revision, lease owner
and expiry. Increase the lease version at takeover and check it on every
subsequent transition. Commit the new state, a versioned application
checkpoint, an append-only audit event and any pending delivery in one
AkiDB-S transaction. A zero-row update rejects a stale worker. A conflict
requires a fresh read and a new decision.

SQLite WAL permits one writer. Managed MVCC uses snapshot isolation and
can admit write skew across different rows. For rules spanning multiple
rows, reserve the writer before reading on every participating path. The
1.0.0 source exposes `WritePolicy::Immediate` on a shared handle. A foreign
key anywhere in the main schema already serializes managed writers.
Follow [ADR-0005](0005-akidb-s-engine-selection.md) to select SQLite WAL for
general local task state and reserve MVCC for measured independent-row
concurrency.
See [transactions and isolation](../../products/akidb-s/README.md#transactions-and-isolation).

### Deliver and observe

After the local commit, a dispatcher reads pending deliveries. Keep network
calls outside the transaction. Recheck authorization before sending. A lease
protects local updates only. The destination must enforce an idempotency key
or provide an authoritative way to determine the outcome. Otherwise pause
an uncertain operation for review. Record a correction or compensation as a
new event, preserving the original decision.

Send only approved facts to retrieval or Memory. Retain the source version,
chunk reference and content hash when available. Keep Memory version IDs
and knowledge generation IDs distinct. Track a contiguous delivery position
per source stream and destination. Use an explicit barrier for fresh reads.
On lag, wait, consult the authorized owner or report the missing version.

For analytics, produce an authorized snapshot at a declared cutoff. Deduplicate
events, apply revisions in order and select one state per run before counting
runs. For a ticket report, reduce again to one row per ticket. Keep attempts
and billable usage at their own level of detail.

### Handle partial failure

| Interruption | Required behavior |
| --- | --- |
| Worker stops before commit begins | No part of that transition survives in the task, audit or delivery tables. |
| Worker loses the commit acknowledgement | Read the durable state by operation ID. Preserve any committed delivery. Retry the decision only after confirming the transition did not commit. |
| Local commit succeeds while a destination is down | Keep the pending record. Show lag and retry with the original key. |
| Destination succeeds before acknowledgement | Reconcile by operation ID. A duplicate acknowledgement cannot advance the run twice. |
| A consumer sees a gap or a conflicting duplicate | Stop progress at the last contiguous position and reconcile with the owner. |
| Access is revoked or a source is deleted | Deny new reads immediately at the authorization boundary. Propagate removals and check cached, replayed and restored copies before use. |
| A backup predates takeover or an external effect | Restore offline. Keep delivery stopped until old workers are fenced and uncertain outcomes are reconciled. |

### Recover across components

A future recovery manifest must identify the workspace, component and schema
versions, snapshot hashes, publication and Memory positions, delivery cutoffs
and policy version. A collection of valid files alone cannot prove that the
positions agree. Keep a recovery generation outside the restored state or
establish exclusive control and invalidate every prior lease before resuming.
Reapply current permissions, retention rules and deletion records. Verify
external outcomes against their owners, rebuild derived views and compare
counts at the recorded cutoffs. Block recovery if any required evidence is
missing. A file restore cannot undo a delivered reply.

## Alternatives and consequences

Independent APIs alone keep installation simple but leave every application
to invent its own retry and audit rules. A shared database kernel would couple
incompatible deployment and recovery requirements. The selected approach
keeps local transactions available during a reporting outage and makes
partial failures visible. It requires explicit reconciliation, versioned
adapters and tests for delayed, duplicated and revoked data.
