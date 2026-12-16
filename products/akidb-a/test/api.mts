// Licensed under the Apache License, Version 2.0.

import {
  agentRuns, analyzeRuns, compileCountRollup, profileRuns, type AnalysisErrorCode, type CountRollupOptions,
  startAnalysis, type AnomalyDiscoveryRequest, type DiagnosisHost, type DiagnosisRequest, type RegisteredDataset,
  type RunHost, type RunRequest, type RunResult,
} from 'akidb-a';

const plan = {
  sourceSql: 'SELECT outcome FROM runs WHERE workspace_id = ?',
  dimensions: ['outcome'],
  groupingSets: [['outcome'], []],
} as const satisfies CountRollupOptions;

const sql: string = compileCountRollup(plan);
const busy: AnalysisErrorCode = 'OWNER_BUSY';
// @ts-expect-error groupingSets is a list of lists
compileCountRollup({ ...plan, groupingSets: ['outcome'] });

const request = {
  dataset: agentRuns.dataset, metrics: ['success_rate', 'run_count'], group_by: ['model_id'],
  period: { start: '2026-11-01', end_exclusive: '2026-12-01', timezone: 'UTC' },
  mode: 'exact', budget: { max_rows: 1000, timeout_ms: 30000 },
} as const satisfies RunRequest;

const host: RunHost = {
  async authorize(approved, signal) {
    if (signal.aborted) return null;
    // @ts-expect-error authorization cannot change the requested metrics
    approved.metrics.push('run_count');
    return {
      workspace_id: 'cedar', metrics: ['success_rate', 'run_count'], dimensions: ['model_id'],
      budget: { max_rows: 1000, timeout_ms: 30_000, max_bytes: 65536 },
      snapshot: { id: 'v1', cutoff_revision: 1n, observed_at: '2026-12-01T00:00:00Z', complete: true },
      async read(sql, bindings, abort) {
        abort.throwIfAborted();
        return [];
      },
    };
  },
};
const result: RunResult = await analyzeRuns(request, host);
const { dataset, period, budget, mode } = request;
const days = await profileRuns({ dataset, period, budget, mode, field: 'day' }, host);
const median: string | undefined = days.profile.quantiles?.p50;
// @ts-expect-error raw identifiers are not profile dimensions
await profileRuns({ dataset, period, budget, mode, field: 'run_id' }, host);
const rate: string | null | undefined = result.rows[0].success_rate;
// @ts-expect-error workspace is selected by the host
await analyzeRuns({ ...request, workspace_id: 'foreign' }, host);
// @ts-expect-error raw SQL is not a dimension
await analyzeRuns({ ...request, group_by: ['model_id; SELECT 1'] }, host);
// @ts-expect-error only catalog metrics are supported
await analyzeRuns({ ...request, metrics: ['revenue'] }, host);

declare const sales: RegisteredDataset;
declare const salesHost: DiagnosisHost;
const diagnosis = {
  goal: 'diagnose_change', dataset: 'orders', metric: 'sales', allowed_dimensions: ['region'],
  period: { start: '2026-11-01', end_exclusive: '2026-12-01' },
  baseline_period: { start: '2026-10-01', end_exclusive: '2026-11-01' },
} satisfies DiagnosisRequest;
const handle = await startAnalysis(sales, diagnosis, salesHost);
const terminal = await handle.result;
if (terminal.status === 'completed' || terminal.status === 'partial') {
  const delta: string | undefined = terminal.result.claims[0]?.delta;
  void delta;
}
// @ts-expect-error A diagnosis requires a baseline period.
await startAnalysis(sales, { ...diagnosis, baseline_period: undefined }, salesHost);

const discovery = {
  goal: 'discover_anomaly', dataset: 'orders', metric: 'sales', time_dimension: 'day',
  period: diagnosis.period, baseline_period: diagnosis.baseline_period, season_length: 7,
} satisfies AnomalyDiscoveryRequest;
const discovered = await (await startAnalysis(sales, discovery, salesHost)).result;
if (discovered.status === 'completed' || discovered.status === 'partial') {
  const observed: string | undefined = discovered.result.series?.anomalies[0]?.observed;
  void observed;
}
// @ts-expect-error Observations come from the authorized catalog, not the goal.
await startAnalysis(sales, { ...discovery, observations: [10, 99] }, salesHost);
