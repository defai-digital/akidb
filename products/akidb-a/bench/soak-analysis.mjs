// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';

const dataset = 'soak_analysis_sales';
const workspace_id = 'soak-reader';
const required = type => ({ type, nullable: false });
const definition = {
  dataset, version: 1, grain: ['workspace_id', 'sale_id'], time_field: 'sold_on',
  columns: { workspace_id: required('VARCHAR'), sale_id: required('BIGINT'), sold_on: required('DATE'),
    region: required('VARCHAR'), amount: required('DECIMAL(24,2)'), paid: required('BOOLEAN') },
  dimensions: { region: { column: 'region', version: 1 } },
  metrics: { revenue: { aggregation: 'sum', column: 'amount', unit: 'USD', version: 1 } },
};

export const analysisSeed = `
CREATE TABLE ${dataset}(workspace_id VARCHAR COLLATE NOCASE, sale_id BIGINT, sold_on DATE,
  region VARCHAR, amount DECIMAL(24,2), paid BOOLEAN);
INSERT INTO ${dataset} VALUES
  ('${workspace_id}', 1, '2026-10-01', 'North', 9007199254740993.10, true),
  ('${workspace_id}', 2, '2026-11-01', 'North', 9007199254740993.15, true),
  ('${workspace_id}', 3, '2026-11-04', 'South', 6.25, true),
  ('${workspace_id}', 4, '2026-10-05', 'West', 1.10, true),
  ('${workspace_id}', 5, '2026-11-07', 'West', 100.00, false),
  ('SOAK-READER', 6, '2026-11-07', 'West', 1000.00, true);
`;

const goal = {
  goal: 'diagnose_change', dataset, metric: 'revenue', allowed_dimensions: ['region'],
  baseline_period: { start: '2026-10-01', end_exclusive: '2026-11-01' },
  period: { start: '2026-11-01', end_exclusive: '2026-12-01' },
  budget: { max_queries: 4, timeout_ms: 5_000 },
};
const expected = JSON.stringify([[null, '5.20'], ['South', '6.25'], ['West', '-1.10'], ['North', '0.05']]);

function checkSession(session) {
  const { result } = session;
  assert.ok(session.status === 'completed' && result?.outcome === 'verified', 'analysis probe did not complete');
  assert.equal(session.budget_usage.queries, 4);
  assert.equal(result.evidence.length, 4);
  assert.ok(JSON.stringify(result.claims.map(({ group, delta }) => [group.region ?? null, delta])) === expected &&
    result.claims.every(claim => claim.total_delta === '5.20'), 'analysis probe did not reconcile');
  assert.ok(/^[0-9a-f]{64}$/.test(result.manifest.result_fingerprint), 'analysis probe fingerprint unavailable');
}

export async function probeAnalysis(sdk, read) {
  const model = sdk.registerDataset(definition);
  const counts = { sessions: 0, evidence_reads: 0, denied_replays: 0, sql_reads: 0 };
  let grants = 0;
  let revoked = false;
  const grant = {
    dataset: model, workspace_id, metrics: ['revenue'], dimensions: ['region'], profiles: [],
    snapshot: { id: 'soak-sales-v1', observed_at: '2026-12-01T00:00:01Z', complete: true,
      coverage: { start: goal.baseline_period.start, end_exclusive: goal.period.end_exclusive } },
    constraints: [{ column: 'paid', op: 'eq', value: 'true' }],
    reuse: { principal_id: 'fixture-reader', policy_version: 'paid-v1', source_version: 'fixture-v1', data_revision: '1' },
    budget: { max_rows: 32, max_bytes: 65_536, timeout_ms: 5_000 },
    read(...args) {
      counts.sql_reads++;
      return read(...args);
    },
  };
  const host = { retain_for_replay: true, authorize() { grants++; return revoked ? null : grant; } };

  const original = await (await sdk.startAnalysis(model, goal, host)).result;
  checkSession(original);
  assert.equal(counts.sql_reads, 4);
  counts.sessions++;

  const edge = original.result.claim_graph[1]?.evidence_indices.at(-1);
  const record = original.result.evidence[edge];
  assert.ok(record?.kind === 'metric' && record.dimension === 'region' && record.window === 'assessment',
    'analysis probe evidence unavailable');
  const beforeEvidence = grants;
  const evidence = await sdk.getAnalysisEvidence(model, original, record.evidence_id, host);
  assert.ok(evidence === record, 'analysis probe evidence changed');
  assert.ok(grants > beforeEvidence, 'analysis probe evidence was not reauthorized');
  assert.equal(counts.sql_reads, 4);
  counts.evidence_reads++;

  const replay = await (await sdk.replayAnalysis(model, original, host)).result;
  checkSession(replay);
  const originalIds = new Set(original.result.evidence.map(entry => entry.query_id));
  assert.ok(replay.session_id !== original.session_id && replay.result.manifest.replay_of === original.session_id &&
    replay.result.manifest.result_fingerprint === original.result.manifest.result_fingerprint &&
    replay.result.evidence.every(entry => !originalIds.has(entry.query_id)), 'analysis probe did not replay fresh evidence');
  assert.equal(counts.sql_reads, 8);
  counts.sessions++;

  revoked = true;
  const beforeDenial = grants;
  const denied = await sdk.replayAnalysis(model, original, host).then(async handle => {
    handle.cancel();
    await handle.result;
    return false;
  }, error => error?.code === 'ACCESS_DENIED');
  assert.ok(denied && grants > beforeDenial, 'analysis probe replay survived revocation');
  counts.denied_replays++;
  assert.deepEqual(counts, { sessions: 2, evidence_reads: 1, denied_replays: 1, sql_reads: 8 });
  return counts;
}
