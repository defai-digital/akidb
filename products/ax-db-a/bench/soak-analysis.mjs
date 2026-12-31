// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';

const dataset = 'soak_analysis_sales';
const workspace_id = 'soak-reader';
const required = type => ({ type, nullable: false });
const definition = {
  dataset, version: 1, grain: ['workspace_id', 'sale_id'], time_field: 'sold_on',
  columns: { workspace_id: required('VARCHAR'), sale_id: required('BIGINT'), sold_on: required('DATE'),
    region: required('VARCHAR'), channel: required('VARCHAR'), amount: required('DECIMAL(24,2)'), paid: required('BOOLEAN') },
  dimensions: {
    region: { column: 'region', version: 1 },
    channel: { column: 'channel', version: 1 },
  },
  metrics: { revenue: { aggregation: 'sum', column: 'amount', unit: 'USD', version: 1 } },
};

export const analysisSeed = `
CREATE TABLE ${dataset}(workspace_id VARCHAR COLLATE NOCASE, sale_id BIGINT, sold_on DATE,
  region VARCHAR, channel VARCHAR, amount DECIMAL(24,2), paid BOOLEAN);
INSERT INTO ${dataset} VALUES
  ('${workspace_id}', 1, '2026-10-01', 'North', 'web', 9007199254740993.10, true),
  ('${workspace_id}', 2, '2026-11-01', 'North', 'web', 9007199254740993.15, true),
  ('${workspace_id}', 3, '2026-11-04', 'South', 'web', 4.25, true),
  ('${workspace_id}', 4, '2026-11-05', 'South', 'store', 2.00, true),
  ('${workspace_id}', 5, '2026-10-05', 'West', 'store', 0.70, true),
  ('${workspace_id}', 6, '2026-10-06', 'West', 'web', 0.40, true),
  ('${workspace_id}', 7, '2026-11-07', 'West', 'hidden', 100.00, false),
  ('SOAK-READER', 8, '2026-11-07', 'West', 'hidden', 1000.00, true);
`;

const goal = {
  goal: 'diagnose_change', dataset, metric: 'revenue', allowed_dimensions: ['region', 'channel'],
  drill_down: true, max_branches: 2,
  baseline_period: { start: '2026-10-01', end_exclusive: '2026-11-01' },
  period: { start: '2026-11-01', end_exclusive: '2026-12-01' },
  budget: { max_queries: 8, timeout_ms: 5_000 },
};

// Every branch cites its own period pair after the shared regional breakdown.
const expected = [
  [{}, '5.20', '5.20', undefined, [0, 1]],
  [{ region: 'South' }, '6.25', '5.20', undefined, [0, 1, 2, 3]],
  [{ region: 'West' }, '-1.10', '5.20', undefined, [0, 1, 2, 3]],
  [{ region: 'North' }, '0.05', '5.20', undefined, [0, 1, 2, 3]],
  [{ region: 'South', channel: 'web' }, '4.25', '6.25', 1, [0, 1, 2, 3, 4, 5]],
  [{ region: 'South', channel: 'store' }, '2.00', '6.25', 1, [0, 1, 2, 3, 4, 5]],
  [{ region: 'West', channel: 'store' }, '-0.70', '-1.10', 2, [0, 1, 2, 3, 6, 7]],
  [{ region: 'West', channel: 'web' }, '-0.40', '-1.10', 2, [0, 1, 2, 3, 6, 7]],
];

function checkSession(session) {
  const { result } = session;
  assert.ok(session.status === 'completed' && result?.outcome === 'verified', 'analysis probe did not complete');
  assert.equal(session.request.max_branches, 2);
  assert.equal(session.budget_usage.queries, 8);
  assert.equal(session.budget_usage.depth, 2);
  assert.equal(result.claims.length, expected.length);
  assert.equal(result.claim_graph.length, expected.length);
  assert.equal(result.remainders, undefined);
  const { evidence, claims, claim_graph } = result;
  assert.deepEqual(evidence.map(({ dimension, window }) => [dimension, window]),
    [null, 'region', 'channel', 'channel'].flatMap(dimension => [[dimension, 'baseline'], [dimension, 'assessment']]));
  assert.equal(new Set(evidence.map(entry => entry.query_id)).size, 8);
  for (const [index, [group, delta, total_delta, parent, indices]] of expected.entries()) {
    const claim = claims[index];
    const node = claim_graph[index];
    const parentId = parent === undefined ? undefined : claims[parent].claim_id;
    assert.deepEqual(claim.group, group);
    assert.equal(claim.delta, delta);
    assert.equal(claim.total_delta, total_delta);
    assert.equal(claim.parent_claim_id, parentId);
    assert.deepEqual(claim.evidence_ids, indices.map(i => evidence[i].evidence_id));
    assert.equal(node.claim_id, claim.claim_id);
    assert.equal(node.parent_claim_id, parentId);
    assert.deepEqual(node.evidence_indices, indices);
  }
  assert.ok(/^[0-9a-f]{64}$/.test(result.manifest.result_fingerprint), 'analysis probe fingerprint unavailable');
}

export async function probeAnalysis(sdk, read) {
  const model = sdk.registerDataset(definition);
  const counts = { sessions: 0, evidence_reads: 0, denied_replays: 0, sql_reads: 0 };
  let grants = 0;
  let westGrant = 0;
  let westRevoked = false;
  const grant = {
    dataset: model, workspace_id, metrics: ['revenue'], dimensions: ['region', 'channel'], profiles: [],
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
  const host = {
    retain_for_replay: true,
    authorize(plan) {
      grants++;
      const west = plan.filters?.some(filter => filter.dimension === 'region' && filter.op === 'eq' && filter.value === 'West');
      if (west) {
        westGrant = grants;
        if (westRevoked) return null;
      }
      return grant;
    },
  };

  const original = await (await sdk.startAnalysis(model, goal, host)).result;
  checkSession(original);
  assert.equal(counts.sql_reads, 8);
  counts.sessions++;

  const edge = original.result.claim_graph.at(-1)?.evidence_indices.at(-1);
  const record = original.result.evidence[edge];
  assert.ok(record?.kind === 'metric' && record.dimension === 'channel' && record.window === 'assessment',
    'analysis probe evidence unavailable');
  const beforeEvidence = grants;
  const evidence = await sdk.getAnalysisEvidence(model, original, record.evidence_id, host);
  assert.ok(evidence === record, 'analysis probe evidence changed');
  assert.ok(westGrant > beforeEvidence, 'analysis probe branch evidence was not reauthorized');
  assert.equal(counts.sql_reads, 8);
  counts.evidence_reads++;

  const replay = await (await sdk.replayAnalysis(model, original, host)).result;
  checkSession(replay);
  const originalIds = new Set(original.result.evidence.map(entry => entry.query_id));
  assert.ok(replay.session_id !== original.session_id && replay.result.manifest.replay_of === original.session_id &&
    replay.result.manifest.result_fingerprint === original.result.manifest.result_fingerprint &&
    replay.result.evidence.every(entry => !originalIds.has(entry.query_id)), 'analysis probe did not replay fresh evidence');
  assert.equal(counts.sql_reads, 16);
  counts.sessions++;

  westRevoked = true;
  const beforeDenial = grants;
  const denied = await sdk.replayAnalysis(model, original, host).then(async handle => {
    handle.cancel();
    await handle.result;
    return false;
  }, error => error?.code === 'ACCESS_DENIED');
  assert.ok(denied && westGrant > beforeDenial, 'analysis probe replay survived second-branch revocation');
  counts.denied_replays++;
  assert.deepEqual(counts, { sessions: 2, evidence_reads: 1, denied_replays: 1, sql_reads: 16 });
  return counts;
}
