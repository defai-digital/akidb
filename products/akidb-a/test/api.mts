// Licensed under the Apache License, Version 2.0.

import {
  agentRuns, analyzeRuns, compileCountRollup, profileRuns, type AnalysisErrorCode, type CountRollupOptions,
  analyzeRunsWithEvidence, exportAnalysisReceipt, getAnalysisEvidence, importAnalysisReceipt, replayAnalysis,
  startAnalysis, type AnalysisReceiptRecord, type EvidenceRequest, type RunEvidenceHost,
  type AnomalyDiscoveryRequest, type DiagnosisHost, type DiagnosisRequest, type RegisteredDataset,
  type ComparisonGoalRequest, type QualityProfileRequest, type RunHost, type RunRequest, type RunResult,
  stageAkidbSSnapshot, type AkidbSSnapshotOptions, type DuckDBConnectionLike, type StagedAkidbSSnapshot,
  backtestForecast, type ForecastBacktestResult, type ForecastMethod,
  openTaskFeed, type TaskDeliveryResult, type TaskEnvelope, type TaskEnvelopeDigests, type TaskFeed,
  type TaskFeedBatch, type TaskFeedDelta, type TaskFeedEvent, type TaskFeedHead, type TaskFeedLookupResult,
  type TaskFeedOptions, type TaskFeedPosition, type MetricRefreshBatch,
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

declare const runEvidence: EvidenceRequest;
declare const combined: RunEvidenceHost;
const verified = await analyzeRunsWithEvidence({ request, evidence: runEvidence }, combined);
const joined: RunResult = verified.chart;
const cutoff: string = verified.manifest.cutoff_revision;
const shared: false = verified.manifest.common_cutoff;
// @ts-expect-error An evidence request cannot relax the host's freshness bound.
await analyzeRunsWithEvidence({ request, evidence: runEvidence, max_gap_ms: 5000 }, combined);
// @ts-expect-error The combined chart requires an evidence grant.
await analyzeRunsWithEvidence({ request, evidence: runEvidence }, { authorize: combined.authorize });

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

const snapshotConnection: DuckDBConnectionLike = {
  async run(sql, bindings) {
    return { async getRowObjects() { return []; }, closeSync() {} };
  },
  async prepare(sql) {
    return { bind(values) {}, async run() { return { closeSync() {} }; }, destroySync() {} };
  },
};
const snapshotOptions = {
  file: '/path/to/akidb-s.sqlite',
  connection: snapshotConnection,
  workspace_id: 'cedar',
  marker: { sql: 'SELECT cutoff_revision, coverage_start, coverage_end_exclusive, observed_ms FROM marker WHERE workspace = ?1' },
  tables: {
    agent_runs: {
      sql: 'SELECT workspace_id, run_id, revision FROM runs WHERE workspace = ?1',
      columns: [
        { name: 'workspace_id', type: 'VARCHAR' },
        { name: 'run_id', type: 'VARCHAR' },
        { name: 'revision', type: 'BIGINT' },
      ],
    },
  },
  limits: { max_rows: 100, max_bytes: 65536 },
} as const satisfies AkidbSSnapshotOptions;
const stagedSnapshot: StagedAkidbSSnapshot = await stageAkidbSSnapshot(snapshotOptions);
const stagedCutoff: bigint = stagedSnapshot.snapshot.cutoff_revision;
const stagedRows: bigint = stagedSnapshot.tables.agent_runs ?? 0n;
const stagedCoverage: string = stagedSnapshot.snapshot.coverage?.start ?? '';
void [stagedCutoff, stagedRows, stagedCoverage];
await stageAkidbSSnapshot({
  ...snapshotOptions,
  tables: {
    runs: {
      sql: 'SELECT 1',
      // @ts-expect-error Only the declared column types are accepted.
      columns: [{ name: 'x', type: 'FLOAT' }],
    },
  },
});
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
const handle = await startAnalysis(sales, { ...diagnosis, allowed_dimensions: ['region', 'status'], drill_down: true }, salesHost);
const branched = await startAnalysis(sales, { ...diagnosis, allowed_dimensions: ['region', 'status'],
  drill_down: true, max_branches: 2 }, salesHost);
branched.cancel();
const terminal = await handle.result;
if (terminal.status === 'completed' || terminal.status === 'partial') {
  const fingerprint: string = terminal.result.manifest.result_fingerprint;
  const id: string | undefined = terminal.result.manifest.replay_of;
  const first = terminal.result.claim_graph[0]?.evidence_indices[0];
  if (first !== undefined) {
    const record = await getAnalysisEvidence(sales, terminal, terminal.result.evidence[first].evidence_id, salesHost);
    const evidenceId: string = record.evidence_id;
    void evidenceId;
  }
  const replay = await replayAnalysis(sales, terminal, { ...salesHost, retain_for_replay: true });
  replay.cancel();
  const receiptKey = new Uint8Array(32);
  const saved: AnalysisReceiptRecord = exportAnalysisReceipt(sales, terminal, { key: receiptKey });
  const savedFormat: 'akidb-a-analysis-receipt' = saved.format;
  const savedVersion: 1 = saved.version;
  const savedId: string = saved.session_id;
  const savedMac: string = saved.mac;
  const savedRetained: boolean = saved.receipt.retained;
  const imported = importAnalysisReceipt(sales, saved, { key: receiptKey });
  const importedReplay = await replayAnalysis(sales, imported, { ...salesHost, retain_for_replay: true });
  importedReplay.cancel();
  void [savedFormat, savedVersion, savedId, savedMac, savedRetained, fingerprint, id];
  // @ts-expect-error Receipt keys must be bytes.
  exportAnalysisReceipt(sales, terminal, { key: 'secret' });
  // @ts-expect-error A session is not a receipt record.
  importAnalysisReceipt(sales, terminal, { key: receiptKey });
  // @ts-expect-error Replay retention is a host option.
  await startAnalysis(sales, { ...diagnosis, retain_for_replay: true }, salesHost);
  // @ts-expect-error Replay requires a session, not a serialized identifier.
  await replayAnalysis(sales, terminal.session_id, salesHost);
  const delta: string | undefined = terminal.result.claims[0]?.delta;
  const parent: string | undefined = terminal.result.claims[1]?.parent_claim_id;
  void parent;
  const other: string | undefined = terminal.result.remainders?.[0]?.delta;
  void other;
  void delta;
}
// @ts-expect-error A diagnosis requires a baseline period.
await startAnalysis(sales, { ...diagnosis, baseline_period: undefined }, salesHost);
// @ts-expect-error Branch selection accepts only a boolean.
await startAnalysis(sales, { ...diagnosis, drill_down: ['region'] }, salesHost);
// @ts-expect-error At most two branches are supported.
await startAnalysis(sales, { ...diagnosis, drill_down: true, max_branches: 3 }, salesHost);
const population_gate = { metric: 'orders', time_dimension: 'day', minimum_per_bucket: 5 };
const guarded = await (await startAnalysis(sales, diagnosis, { ...salesHost, population_gate })).result;
if (guarded.status === 'completed') {
  const gaps: number | undefined = guarded.result.population?.assessment.low_buckets;
  void gaps;
}
// @ts-expect-error Population floors belong to the host policy.
await startAnalysis(sales, { ...diagnosis, population_gate }, salesHost);

const discovery = {
  goal: 'discover_anomaly', dataset: 'orders', metric: 'sales', time_dimension: 'day',
  period: diagnosis.period, baseline_period: diagnosis.baseline_period, season_length: 7,
} satisfies AnomalyDiscoveryRequest;
const discovered = await (await startAnalysis(sales, discovery, salesHost)).result;
if (discovered.status === 'completed' || discovered.status === 'partial') {
  const observed: string | undefined = discovered.result.series?.anomalies[0]?.observed;
  const threshold: 3.5 | undefined = discovered.result.series?.method.threshold;
  void threshold;
  const slope: number | undefined = discovered.result.series?.trend?.slope_per_bucket;
  void slope;
  void observed;
}
// @ts-expect-error Observations come from the authorized catalog, not the goal.
await startAnalysis(sales, { ...discovery, observations: [10, 99] }, salesHost);
// @ts-expect-error Branch selection applies only to a change diagnosis.
await startAnalysis(sales, { ...discovery, max_branches: 2 }, salesHost);

const profile = {
  goal: 'profile_quality', dataset: 'orders', metric: 'orders', time_dimension: 'day',
  period: diagnosis.period, baseline_period: diagnosis.baseline_period, allowed_dimensions: ['region'],
} satisfies QualityProfileRequest;
const health = await (await startAnalysis(sales, profile, salesHost)).result;
if (health.status === 'completed' || health.status === 'partial') {
  const numerator: string | undefined = health.result.quality?.dimensions[0]?.distribution_shift.numerator;
  void numerator;
}
// @ts-expect-error Quality profiles require an authorized time dimension.
await startAnalysis(sales, { ...profile, time_dimension: undefined }, salesHost);

const family = { metric: 'sales', group_dimension: 'region', unit_dimension: 'account', groups: ['East', 'West'] };
const compare = {
  ...family, goal: 'compare_groups', dataset: 'orders', period: diagnosis.period,
} satisfies ComparisonGoalRequest;
const comparison = await (await startAnalysis(sales, compare, {
  ...salesHost, comparison_design: { ...family, design: 'independent', minimum_units: 5, version: 1 },
})).result;
if (comparison.status === 'completed' && comparison.result.comparison) {
  const causal: false = comparison.result.comparison.causal_claim;
  const confidence: 0.95 = comparison.result.comparison.confidence;
  void [causal, confidence];
}
// @ts-expect-error A caller cannot attest independence.
await startAnalysis(sales, { ...compare, design: 'independent' }, salesHost);

const forecastRequest = {
  values: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], horizon: 2, season_length: 1,
  methods: ['naive', 'drift'], interval: { coverage: 0.8 },
} as const;
const forecast: ForecastBacktestResult = backtestForecast(forecastRequest);
const forecastMethod: ForecastMethod = forecast.methods[0]?.name ?? 'naive';
const forecastStep: number | null | undefined = forecast.methods[0]?.steps[0]?.mase;
const forecastBest: number | null = forecast.best?.mean_mase ?? null;
const forecastLeak: 'passed' = forecast.leakage_check;
const forecastOrigins: number = forecast.origins;
void [forecastMethod, forecastStep, forecastBest, forecastLeak, forecastOrigins];
// @ts-expect-error Coverage is limited to 0.8, 0.9 or 0.95.
backtestForecast({ ...forecastRequest, interval: { coverage: 0.85 } });
// @ts-expect-error Only the baseline forecast methods are supported.
backtestForecast({ ...forecastRequest, methods: ['arima'] });

const taskEnvelope = {
  workspace_id: 'cedar', task_id: 'task-1', run_id: 'run-1', attempt_id: 'attempt-1',
  operation_id: 'op-1', event_id: 'evt-1', sequence: '1', destination: 'analytics', payload: '{}',
} as const satisfies TaskEnvelope;
const taskFeedOptions = {
  filename: '/private/tasks.sqlite', workspace_id: 'cedar', destination: 'analytics',
  source_id: 'task-feed-v1', version: 7,
  decode(payload: string): TaskFeedEvent {
    return { workspace_id: 'cedar', revision: 1n, payload };
  },
} as const satisfies TaskFeedOptions;
const taskFeed: TaskFeed = await openTaskFeed(taskFeedOptions);
const taskDigests: TaskEnvelopeDigests = taskFeed.envelopeDigests(taskEnvelope);
const taskPayloadDigest: string = taskDigests.payload_sha256;
const taskEnvelopeDigest: string = taskDigests.envelope_sha256;
const taskDocumentId: string = taskDigests.document_id;
const delivered: TaskDeliveryResult = taskFeed.deliver(taskEnvelope);
const deliveryOutcome: 'delivered' | 'conflict' = delivered.outcome;
const deliveryPosition: bigint = delivered.position;
const found: TaskFeedLookupResult = taskFeed.lookup(taskEnvelope.operation_id, taskEnvelopeDigest);
const lookupStatus: 'delivered' | 'absent' | 'conflict' = found.status;
const foundPosition: bigint | undefined = found.status === 'absent' ? undefined : found.position;
const taskHead: TaskFeedHead = taskFeed.head();
const taskSnapshot: TaskFeedBatch = taskFeed.readSnapshot();
const metricBatch: MetricRefreshBatch = taskSnapshot;
const taskRows: bigint = taskSnapshot.row_count;
const taskRowPosition: bigint | undefined = taskSnapshot.rows[0]?.position;
const taskFrom: TaskFeedPosition = {
  id: taskHead.snapshot_id, position: taskHead.position,
  cutoff_revision: taskHead.cutoff_revision, observed_at: '2026-12-01T00:00:00Z', complete: true,
};
const taskDelta: TaskFeedDelta | null = taskFeed.readChanges(taskFrom);
taskFeed.close();
void [taskPayloadDigest, deliveryOutcome, deliveryPosition, lookupStatus, foundPosition, metricBatch,
  taskRows, taskRowPosition, taskDelta];
// @ts-expect-error Sequence is canonical decimal text, not a number.
const badTaskEnvelope: TaskEnvelope = { ...taskEnvelope, sequence: 1 };
// @ts-expect-error Positions preserve BIGINT precision.
const lossyTaskFrom: TaskFeedPosition = { id: taskHead.snapshot_id, position: 1 };
// @ts-expect-error Only one event decoder is supplied by the host.
await openTaskFeed({ ...taskFeedOptions, decode: undefined });
void [badTaskEnvelope, lossyTaskFrom];
