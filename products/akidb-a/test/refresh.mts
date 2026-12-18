// Licensed under the Apache License, Version 2.0.

import {
  openRunMaterialization, type RunMaterializationOptions, type RunRefreshBatch,
  type RunRefreshDelta, type RunRefreshEvent, type RunRefreshGrant, type RunRequest,
} from 'akidb-a';

declare const request: RunRequest;
const deletion: RunRefreshEvent = { workspace_id: 'cedar', run_id: 'r1', revision: 3n, deleted: true };
const batch: RunRefreshBatch = {
  version: 1, complete: true, workspace_id: 'cedar', source_id: 's1', snapshot_id: 'v2',
  cutoff_revision: 3n, position: 1n, row_count: 1n, rows: [deletion],
};
const grant: RunRefreshGrant = {
  workspace_id: 'cedar', source_id: 's1', principal_id: 'reader', policy_version: 'p1',
  metrics: request.metrics, dimensions: request.group_by, budget: { ...request.budget, max_bytes: 65536 },
  snapshot: { id: 'v2', position: 1n, cutoff_revision: 3n, observed_at: '2026-11-01T00:00:00Z', complete: true },
  readSnapshot: () => batch,
  async readChanges(from, signal) {
    signal.throwIfAborted();
    if (from.position !== 0n) return null;
    return {
      ...batch, after: from.position, from_snapshot_id: from.id,
      rows: (async function* () { yield [{ ...deletion, position: 1n }]; })(),
    };
  },
};
const options: RunMaterializationOptions = {
  request, filename: '/private/analytics.db', verify_every: 1,
  authorize(plan, signal, operation) {
    return !signal.aborted && plan.mode === 'exact' && operation === 'refresh' ? grant : null;
  },
};
const materialization = await openRunMaterialization(options);
const result = await materialization.refresh();
const method: 'current' | 'incremental' | 'snapshot' = result.method;
const verified: true | undefined = result.verified;
const count: string | undefined = result.rows[0].run_count;
const position: string = result.position;
// @ts-expect-error No raw SQL is accepted by a materialization.
await materialization.read('SELECT 1');
// @ts-expect-error Tombstones carry no payload.
const payload: RunRefreshEvent = { ...deletion, outcome: 'failed' };
// @ts-expect-error Positions and revisions must preserve BIGINT precision.
const lossy: RunRefreshBatch = { ...batch, position: 1 };
// @ts-expect-error Delta events need contiguous positions.
const delta: RunRefreshDelta = { ...batch, after: 0n, from_snapshot_id: 'v1' };
// @ts-expect-error The host must supply a versioned policy.
const partial: RunRefreshGrant = { ...grant, policy_version: undefined };
materialization.clear();
materialization.close();
