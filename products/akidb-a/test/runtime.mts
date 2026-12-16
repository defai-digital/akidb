// Licensed under the Apache License, Version 2.0.

import {
  analyze, analyzeRuns, createAnalyticsRuntime, type AnalyticsRuntime, type AnalyticsHealth,
  type AnalysisRequest, type DatasetHost, type RegisteredDataset,
  type ReuseScope, type RunHost, type RunRequest,
} from 'akidb-a';

const manager: AnalyticsRuntime = createAnalyticsRuntime({
  max_concurrent: 3, max_queued: 13, cache_bytes: 65_536,
});
const scope: ReuseScope = {
  principal_id: 'reader', policy_version: 'v1', source_version: 'catalog-v1', data_revision: '8',
};
const owner: RunHost = {
  authorize(plan) {
    return {
      workspace_id: 'team', metrics: plan.metrics, dimensions: plan.group_by,
      snapshot: { id: 'v1', cutoff_revision: 1n, observed_at: '2026-12-01T00:00:00Z', complete: true },
      budget: { ...plan.budget, max_bytes: 65536 }, reuse: scope,
      async read() { return []; },
    };
  },
};
declare const plan: RunRequest;
const result = await analyzeRuns(plan, manager.host(owner));
const cache: 'disabled' | 'hit' | 'miss' = result.cache;
declare const dataset: RegisteredDataset, chart: AnalysisRequest, datasetOwner: DatasetHost;
const registered = await analyze(dataset, chart, manager.host(datasetOwner));
const status: 'disabled' | 'hit' | 'miss' = registered.cache;
// @ts-expect-error the manager must preserve distinct host authorization contracts
await analyze(dataset, chart, manager.host(owner));
const customHost = { authorize: (input: { dataset: 'sales' }) => input.dataset };
const sales: 'sales' = manager.host(customHost).authorize({ dataset: 'sales' });
const health: AnalyticsHealth = manager.health();
// @ts-expect-error health snapshots expose no SQL strings
health.sql;
// @ts-expect-error a limit must be a number
createAnalyticsRuntime({ max_concurrent: '1' });
// @ts-expect-error hosts supply an authorization function
manager.host({});
// @ts-expect-error partial identity cannot opt in to cache reuse
const missing: ReuseScope = { principal_id: 'reader' };
manager.clear();
await manager.close();
