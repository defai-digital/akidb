# ADR-0006 — Cross-component task SDK and recovery manifest

**Accepted** on 19 December 2026 · Implemented as previews; see
[Implementation status](#implementation-status). The
[envelope contract](../development/task-envelope.md) and its test vectors
are fixed. It extends the
proposed protocol in [ADR-0001](0001-agentic-data-platform.md) and keeps
the boundaries in [ADR-0002](0002-agentic-analytics.md) and
[ADR-0003](0003-product-interfaces.md).

## Context

The AkiDB-S slice of the ADR-0001 protocol is in preview as
[`akidb_s::tasks`](../../products/akidb-s/README.md#task-protocol-preview).
It commits fenced transitions, audit events and pending deliveries on SQLite
WAL or managed MVCC. On SQLite WAL it adds a local dispatcher, an operator
pause, a recovery pause and a lease fence. AkiDB-A already consumes
revisioned, positioned event feeds through `openRunMaterialization` and
`openMetricMaterialization`. AkiDB-R accepts point upserts over gRPC and
keeps a source version and content hash with each chunk.

Three parts are still missing:

1. A typed way to deliver one committed effect to AkiDB-R or AkiDB-A and
   to ask the destination what happened to it.
2. A manifest that records, for one workspace, the positions every
   component had reached, so a restore can show that they agree.
3. A recovery generation that survives a restore of AkiDB-S. Today
   `akidb_task_control` lives in the same database file as the task
   tables, so restoring an older backup also restores an older generation.
   ADR-0001 requires that generation to live outside the restored state.

## Decision

### One envelope, owned by each destination

Define a versioned delivery envelope with the ADR-0001 identifiers:
`workspace_id`, `task_id`, `run_id`, `attempt_id`, `operation_id`,
`event_id`, `sequence`, `destination`, the payload, and a SHA-256 digest of
that payload. The envelope is a contract, not a runtime. No component opens
another component's files, and no shared database or query layer is
introduced.

Each destination provides an adapter with two operations:

| Operation | Result | Rule |
| --- | --- | --- |
| `deliver(envelope)` | `Delivered`, `Retry` or `Uncertain` | The destination stores `operation_id` as an idempotency key and treats a repeat with the same digest as already delivered. A repeat with a different digest is a conflict, not a delivery. |
| `lookup(workspace_id, operation_id)` | `Delivered`, `Absent` or `Conflict`, with the destination position | Answers from the destination's own durable state so an `Uncertain` delivery can be reconciled. |

These outcomes map onto the existing `SendOutcome` and `DeliveryAck` in
`akidb_s::tasks`, so `dispatch` remains the only sender.

- **AkiDB-R adapter.** Upserts approved facts through the public gRPC API.
  It records `operation_id` and the payload digest with the chunk's source
  version, and it reports the retrieval position after the write.
- **AkiDB-A adapter.** Appends the envelope to the host's revisioned event
  feed at the next contiguous position. The materialization handles read
  that feed. AkiDB-A still never receives task tables or live AkiDB-S
  files.

### Packaging

Ship thin clients, not a service: a Rust crate that wraps `akidb_s::tasks`
and the AkiDB-R adapter, and a Node module that implements the AkiDB-A
feed adapter. Each client depends only on the public interface of the
component it calls. The SDK version is separate from the component
versions, and every envelope carries its schema version.

### Recovery generation outside the restored state

Keep the recovery generation in a small control store that is never part
of an AkiDB-S backup. For example, use a separate file next to the
database that `begin_recovery` advances before it fences leases. A restore
must leave delivery paused until the restored database records the
current generation. A host that cannot keep such a store must establish
exclusive control and invalidate every prior lease before resuming, as
ADR-0001 allows.

### Recovery manifest v1

A recovery manifest is a canonical JSON document for one workspace,
authenticated with an HMAC key the host holds, like AkiDB-A replay
receipts. It records:

- the workspace, the recovery generation and the policy version
- for each component: its name, version and schema version, a snapshot
  SHA-256 or published generation ID, and its position or cutoff
- for each destination: the last delivered `operation_id` position and
  the counts of pending, blocked and delivered records
- the AkiDB-S summary that `recovery_manifest` already returns

Recovery runs in this order:

1. `begin_recovery`
2. reconcile each blocked or uncertain delivery, and each pending one, with
   `lookup`
3. collect every component's manifest entry
4. verify that the positions agree
5. rebuild derived views and compare counts at the recorded cutoffs
6. `finish_recovery` with the generation from step 1

Reconciliation comes before the manifest, because verification refuses
blocked deliveries and compares delivered counts. Dispatch stays paused, so
pending deliveries are allowed and are sent after step 6.

Any missing entry or disagreement blocks step 6.

## Not part of this decision

- distributed transactions or two-phase commit across components
- a router that chooses an engine for a query, or any HTAP positioning
- reading live AkiDB-S or AkiDB-R files from another component
- automatic compensation: a correction stays a new event, as in ADR-0001

## Implementation status

| Part | Where | Status |
| --- | --- | --- |
| Envelope v1 and test vectors | [task-envelope.md](../development/task-envelope.md) | Done |
| External recovery generation | `RecoveryControl` in `akidb_s::tasks` (SQLite WAL API) | Done. The control also records the task write epoch before each send, so a restore that loses state a destination has seen stays paused without a recovery. The MVCC preview still keeps the generation in the database. |
| AkiDB-A feed adapter | `openTaskFeed` in `akidb-a` | Done |
| AkiDB-R adapter | `crates/task-delivery` | Done |
| Recovery manifest v1 | `manifest` in `crates/task-delivery`, [recovery-manifest.md](../development/recovery-manifest.md); per-destination counts and `resolve_blocked_delivery` in `akidb_s::tasks` | Done |

## Acceptance tests

Each item below has a test: the crash-per-step and restore tests in
`products/akidb-s/tests/tasks.rs`, the replay and conflict tests in
`products/akidb-a/test/task-feed.test.mjs` and `crates/task-delivery`, the
rebuilt-feed and revoked-grant test in `task-feed.test.mjs`, and the
manifest tests in `crates/task-delivery/tests/manifest.rs`. The
`finish_recovery` gate on the manifest is the host's call order; AkiDB-S
itself also refuses to finish while a delivery is blocked.

- A crash injected after each recovery step leaves delivery paused and the
  manifest unchanged or rebuildable.
- Replaying a delivery to each adapter produces one effect. A changed
  digest for the same `operation_id` is reported as a conflict.
- A gap in the AkiDB-A feed falls back to a full rebuild. A revoked grant
  stops delivery at the authorization boundary.
- Restoring an AkiDB-S backup taken before a takeover cannot resume
  delivery until the external generation matches.
- A manifest whose positions disagree, or whose HMAC fails, blocks
  `finish_recovery`.

## Alternatives

- **A coordinating service.** It would add a stateful dependency to every
  local transaction and its own recovery problem.
- **Folding the envelope into AkiDB-S tables that other components read.**
  This would break the one-owner rule in ADR-0003.
- **Leaving integration to each application.** This is the current state.
  It is the problem ADR-0001 set out to remove.
