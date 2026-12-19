// Licensed under the Apache License, Version 2.0.

import {
  openMetricMaterialization, type AnalysisRequest, type MetricMaterializationOptions,
  type MetricRefreshBatch, type MetricRefreshEvent, type MetricRefreshGrant, type RegisteredDataset,
} from 'akidb-a';

declare const model: RegisteredDataset;
declare const request: AnalysisRequest;
const deletion: MetricRefreshEvent = {
  workspace_id: 'cedar', order_id: 1n, revision: 3n, deleted: true,
};
const batch: MetricRefreshBatch = {
  version: 7, complete: true, workspace_id: 'cedar', source_id: 's1', snapshot_id: 'v2',
  cutoff_revision: 3n, position: 1n, row_count: 1n, rows: [deletion],
};
const grant: MetricRefreshGrant = {
  dataset: model, workspace_id: 'cedar', source_id: 's1', principal_id: 'reader', policy_version: 'p1',
  metrics: request.metrics, dimensions: request.group_by,
  constraints: [{ column: 'visible', op: 'eq', value: 'true' }],
  budget: { max_rows: 100, timeout_ms: 5000, max_bytes: 65536 },
  snapshot: {
    id: 'v2', position: 1n, cutoff_revision: 3n,
    observed_at: '2026-12-01T00:00:00Z', complete: true,
  },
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
const options: MetricMaterializationOptions = {
  filename: '/private/analytics.db', model, request, verify_every: 1,
  authorize(plan, signal, operation) {
    return !signal.aborted && plan.mode === 'exact' && operation === 'refresh' ? grant : null;
  },
};
const materialization = await openMetricMaterialization(options);
const result = await materialization.refresh();
const method: 'current' | 'incremental' | 'snapshot' = result.method;
const verified: true | undefined = result.verified;
const orders: string | null | undefined = result.rows[0].orders;
const position: string = result.position;
const version: number = result.metric_versions.orders;
// @ts-expect-error No raw SQL is accepted by a materialization.
await materialization.read('SELECT 1');
// @ts-expect-error Positions and revisions must preserve BIGINT precision.
const lossy: MetricRefreshBatch = { ...batch, position: 1 };
// @ts-expect-error The host must supply a versioned policy.
const partial: MetricRefreshGrant = { ...grant, policy_version: undefined };
// @ts-expect-error A plain definition is not a trusted registration.
const untrusted: MetricRefreshGrant = { ...grant, dataset: { dataset: 'orders' } };
materialization.clear();
materialization.close();
void [method, verified, orders, position, version, lossy, partial, untrusted];
