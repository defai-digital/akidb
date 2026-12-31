// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { anomalyBucketStarts, sessionPlan, validateAnalysisRequest, validateAnalysisSession } from '../src/analysis-contracts.mjs';
import { claimGraph, resultFingerprint, sealAnalysisDraft } from '../src/analysis-fingerprint.mjs';
import { model, permit, policy } from './support/catalog.mjs';

const goal = {
  goal: 'diagnose_change', dataset: 'orders', metric: 'sales', allowed_dimensions: ['region'],
  period: { start: '2026-11-01', end_exclusive: '2026-12-01' },
  baseline_period: { start: '2026-10-01', end_exclusive: '2026-11-01' },
};
const grant = {
  dataset: model, metrics: ['sales'], dimensions: ['region'], budget: { max_queries: 8 },
  snapshot: policy.snapshot,
};
const usage = { queries: 2, elapsed_ms: 30.5, depth: 1 };
const claim = {
  claim_id: 'claim', type: 'additive_contribution', group: { region: null },
  delta: '-9007199254740993.10', total_delta: '-18446744073709551614.20', contribution_share: 0.5,
  unit: 'USD', evidence_ids: ['metric'], verification: 'reconciled', causal_claim: false,
};
const manifest = {
  manifest_id: 'manifest', source: {
    dataset: 'orders', version: 7, snapshot_id: policy.snapshot.id,
    observed_at: policy.snapshot.observed_at, complete: true,
  },
  metric: { metric: 'sales', version: 3 }, plan_fingerprint: 'b'.repeat(64), planner_version: 1,
  operators: [{ operator: 'additive_change', version: 4 }], replay_unavailable: 'Snapshot retention expired',
};
const evidence = {
  evidence_id: 'metric', kind: 'metric', manifest_ref: 'manifest', query_id: 'q1',
  query_fingerprint: 'a'.repeat(64), operator: 'additive_change', operator_version: 4,
};
const result = { outcome: 'verified', manifest, claims: [claim], evidence: [evidence], warnings: [] };
const published = { session_id: 's1', status: 'completed', budget_usage: usage, result };
const denied = { code: 'ACCESS_DENIED' };
const invalid = { code: 'INVALID_RESULT' };

test('resolve and copy the goal, budget, allowlist, catalog version and trusted snapshot', () => {
  const input = structuredClone(goal);
  const owner = { ...grant, snapshot: { ...grant.snapshot } };
  const request = validateAnalysisRequest(input, owner);
  assert.deepEqual(request.period, { ...goal.period, timezone: 'UTC' });
  assert.deepEqual(request.baseline_period, { ...goal.baseline_period, timezone: 'UTC' });
  assert.deepEqual(request.budget, {
    max_queries: 8, timeout_ms: 120_000, max_depth: 3, top_k: 10, max_candidate_dimensions: 5,
  });
  assert.deepEqual(request.snapshot, grant.snapshot);
  assert.equal(request.dataset_version, 7);
  assert.equal(request.metric_version, 3);
  input.allowed_dimensions.push('account');
  input.period.start = '2027-02-11';
  owner.snapshot.id = 'different';
  assert.deepEqual(request.allowed_dimensions, ['region']);
  assert.equal(request.snapshot.id, grant.snapshot.id);
  assert.ok(Object.isFrozen(request.period) && Object.isFrozen(request.snapshot));
});

test('bind opt-in root branch width to a distinct plan and preserve the default fingerprint', () => {
  const defaultRequest = validateAnalysisRequest({ ...goal, drill_down: true }, grant);
  const explicitOne = validateAnalysisRequest({ ...goal, drill_down: true, max_branches: 1 }, grant);
  assert.deepEqual(defaultRequest, explicitOne);
  assert.deepEqual(sessionPlan(defaultRequest), sessionPlan(explicitOne));
  const two = validateAnalysisRequest({ ...goal, drill_down: true, max_branches: 2 }, grant);
  assert.equal(two.max_branches, 2);
  assert.notEqual(sessionPlan(two).plan_fingerprint, sessionPlan(defaultRequest).plan_fingerprint);
  assert.equal(sessionPlan(two).semantics.ranking.max_branches, 2);
  assert.deepEqual(sessionPlan(two).operators.find(entry => entry.operator === 'ranked_drill_down'),
    { operator: 'ranked_drill_down', version: 2 });
  for (const input of [{ max_branches: 1 }, { drill_down: false, max_branches: 2 },
    ...[0, 3, 1.5, '2', undefined, null].map(max_branches => ({ drill_down: true, max_branches }))]) {
    assert.throws(() => validateAnalysisRequest({ ...goal, ...input }, grant), { code: 'INVALID_REQUEST' });
  }
});

// Seal each synthetic draft after mutation so the structural verifier
// must actually check the schedule, rather than reject a stale fingerprint.
function branchedPublication(mutator = () => {}, max_queries = 8) {
  const session_id = 'branched';
  const dimensions = ['region', 'status'];
  const request = validateAnalysisRequest({ ...goal, allowed_dimensions: dimensions,
    drill_down: true, max_branches: 2, budget: { top_k: 2, max_queries },
  }, { ...grant, dimensions });
  const makeClaim = (claim_id, group, delta, total_delta, indices, parent_claim_id) => ({
    claim_id, type: 'additive_contribution', group, delta, total_delta,
    contribution_share: Number(delta) / Number(total_delta), unit: 'USD',
    evidence_ids: indices.map(index => 'e' + index), verification: 'reconciled', causal_claim: false,
    ...(parent_claim_id && { parent_claim_id }),
  });
  const makeRemainder = (id, dimension, delta, total, indices, parent) => {
    const { group, ...entry } = makeClaim(id, {}, delta, total, indices, parent);
    return { ...entry, dimension, omitted_groups: 1 };
  };
  const total = [0, 1], root = [...total, 2, 3], north = [...root, 4, 5], south = [...root, 6, 7];
  const evidence = [null, null, 'region', 'region', 'status', 'status', 'status', 'status']
    .map((dimension, i) => ({ evidence_id: 'e' + i, query_id: 'q' + i, kind: 'metric',
      manifest_ref: session_id + ':manifest', query_fingerprint: 'a'.repeat(64),
      operator: 'catalog_aggregate', operator_version: 1, dimension, window: i % 2 ? 'assessment' : 'baseline' }));
  const claims = [
    makeClaim('total', {}, '20.00', '20.00', total),
    makeClaim('north', { region: 'North' }, '12.00', '20.00', root),
    makeClaim('south', { region: 'South' }, '8.00', '20.00', root),
    makeClaim('na', { region: 'North', status: 'A' }, '9.00', '12.00', north, 'north'),
    makeClaim('nb', { region: 'North', status: 'B' }, '5.00', '12.00', north, 'north'),
    makeClaim('sa', { region: 'South', status: 'A' }, '20.00', '8.00', south, 'south'),
    makeClaim('sb', { region: 'South', status: 'B' }, '-15.00', '8.00', south, 'south'),
  ];
  const remainders = [
    makeRemainder('rroot', 'region', '0.00', '20.00', root),
    makeRemainder('rn', 'status', '-2.00', '12.00', north, 'north'),
    makeRemainder('rs', 'status', '3.00', '8.00', south, 'south'),
  ];
  const result = { outcome: 'verified', manifest: { ...sessionPlan(request), manifest_id: session_id + ':manifest' },
    claims, remainders, evidence, warnings: ['TOP_K_TRUNCATED'] };
  const state = { session_id, status: 'completed', budget_usage: { queries: 8, depth: 2, elapsed_ms: 1 }, result };
  mutator(state);
  result.claim_graph = claimGraph(result);
  result.manifest.result_fingerprint = resultFingerprint(request, result);
  sealAnalysisDraft(request, result);
  return validateAnalysisSession(state, request);
}

test('verify both root paths and their separate ranked remainders', () => {
  assert.equal(branchedPublication().result.remainders.length, 3);
  const invalidBranch = mutate => assert.throws(() => branchedPublication(mutate), invalid);
  invalidBranch(({ result }) => { result.claims[4].group.status = result.claims[3].group.status; });
  invalidBranch(({ result }) => { result.claims[6].group.region = 'North'; });
  invalidBranch(({ result }) => {
    const reused = result.claims[3].evidence_ids;
    for (const entry of [...result.claims.slice(5), result.remainders[2]]) entry.evidence_ids = reused;
  });
  invalidBranch(({ result }) => {
    result.claims.splice(3, 4, ...result.claims.slice(5), ...result.claims.slice(3, 5));
    [result.remainders[1], result.remainders[2]] = [result.remainders[2], result.remainders[1]];
  });
  invalidBranch(({ result }) => {
    result.remainders[2].delta = '3.01';
  });
  invalidBranch(({ result }) => {
    result.evidence[6].operator = 'ranked_drill_down';
    result.evidence[6].operator_version = 2;
  });
  invalidBranch(({ result }) => { result.manifest.operators = result.manifest.operators.map(entry =>
    entry.operator === 'ranked_drill_down' ? { ...entry, version: 1 } : entry); });
  invalidBranch(state => {
    state.result.claims.splice(5);
    state.result.remainders.pop();
    state.result.evidence.splice(6);
    state.budget_usage.queries = 6;
  });
});

test('partial branch publications retain the complete prefix only', () => {
  function interrupt(state, reason, retainPair) {
    const { result } = state;
    result.claims.splice(5);
    result.remainders.pop();
    if (!retainPair) result.evidence.splice(6);
    result.outcome = 'partial';
    result.warnings.push(reason);
    state.budget_usage.queries = result.evidence.length;
    state.status = 'partial';
  }
  const budgetLimited = branchedPublication(state => interrupt(state, 'QUERY_BUDGET_LIMIT', false), 7);
  assert.equal(budgetLimited.budget_usage.queries, 6);
  assert.equal(budgetLimited.result.claims[2].delta, '8.00');
  const missing = branchedPublication(state => interrupt(state, 'MISSING_DIMENSION_VALUES', true));
  assert.equal(missing.result.evidence.length, 8);
  assert.throws(() => branchedPublication(state => interrupt(state, 'MISSING_DIMENSION_VALUES', false)), invalid);
  assert.throws(() => branchedPublication(state => interrupt(state, 'QUERY_BUDGET_LIMIT', true)), invalid);
});

test('accept a catalog owner grant and keep its per-query limits out of the session budget', () => {
  const owner = permit(async () => []).authorize();
  const request = validateAnalysisRequest(goal, owner);
  assert.equal(request.budget.timeout_ms, policy.budget.timeout_ms);
  assert.equal(request.budget.max_queries, 40);
  assert.equal(Object.hasOwn(request.budget, 'max_rows'), false);
  assert.equal(Object.hasOwn(request.budget, 'max_bytes'), false);
  assert.throws(() => validateAnalysisRequest({
    ...goal, budget: { timeout_ms: policy.budget.timeout_ms + 1 },
  }, owner), { code: 'LIMIT_EXCEEDED' });
  assert.throws(() => validateAnalysisRequest({ ...goal, budget: { max_rows: 2 } }, owner),
    { code: 'INVALID_REQUEST' });
});

test('refuse unsupported input, permissions, conflicting bounds and weak source identity', () => {
  const approve = (input, scope = grant) => validateAnalysisRequest({ ...goal, ...input }, scope);
  assert.throws(() => approve({ metric: 'paid' }), denied);
  assert.throws(() => approve({ allowed_dimensions: ['account'] }), denied);
  assert.throws(() => approve({ allowed_dimensions: ['region', 'region'] }), { code: 'INVALID_REQUEST' });
  assert.throws(() => approve({ include_document_evidence: true }), denied);
  assert.throws(() => approve({ budget: { max_queries: 9 } }), { code: 'LIMIT_EXCEEDED' });
  assert.throws(() => approve({ budget: { timeout_ms: 120_001 } }), { code: 'LIMIT_EXCEEDED' });
  assert.throws(() => approve({ period: { ...goal.period, start: '2026-11-31' } }), { code: 'INVALID_REQUEST' });
  assert.throws(() => approve({ period: { ...goal.period, timezone: 'Asia/Tokyo' } }), { code: 'INVALID_REQUEST' });
  assert.throws(() => approve({ workspace_id: 'untrusted' }), { code: 'INVALID_REQUEST' });
  assert.throws(() => approve({}, { ...grant, snapshot: { ...grant.snapshot, complete: false } }),
    { code: 'INCOMPLETE_SOURCE' });
  assert.throws(() => approve({}, { ...grant, snapshot: { ...grant.snapshot, observed_at: 'bad' } }),
    { code: 'INVALID_SOURCE' });
  let called = false;
  const period = { ...goal.period };
  Object.defineProperty(period, 'timezone', { get() { called = true; return 'UTC'; } });
  assert.throws(() => approve({ period }), { code: 'INVALID_REQUEST' });
  assert.equal(called, false);
});

test('publish lossless claims with qualified metric references and immutable copies', () => {
  const input = structuredClone(published);
  const request = validateAnalysisRequest(goal, grant);
  const session = validateAnalysisSession(input, request);
  assert.equal(session.schema_version, 1);
  assert.equal(session.request, request);
  const copied = JSON.parse(JSON.stringify(session)).result.claims[0];
  assert.equal(copied.delta, claim.delta);
  assert.equal(copied.total_delta, claim.total_delta);
  input.result.claims[0].group.region = 'new';
  assert.equal(session.result.claims[0].group.region, null);
  assert.ok(Object.isFrozen(session.result.claims[0].evidence_ids));
  assert.throws(() => validateAnalysisSession(input, { ...request }), invalid);
});

test('reject invalid publication links, snapshots, values and unfinished states', () => {
  const request = validateAnalysisRequest(goal, grant);
  const check = mutate => {
    const candidate = structuredClone(published);
    mutate(candidate);
    assert.throws(() => validateAnalysisSession(candidate, request), invalid);
  };
  check(state => { state.status = 'verifying'; });
  check(state => { state.budget_usage.queries = request.budget.max_queries + 1; });
  check(state => { state.result.manifest.source.snapshot_id = 'other-snapshot'; });
  check(state => { state.result.manifest.source.observed_at = '2026-12-01T00:00:02Z'; });
  check(state => { state.result.manifest.metric.version = 4; });
  check(state => { state.result.evidence[0].operator_version = 5; });
  check(state => { state.result.evidence[0].manifest_ref = 'other-manifest'; });
  check(state => { state.result.evidence.push({ ...evidence }); });
  check(state => { state.result.claims.push({ ...claim }); });
  check(state => { state.result.claims[0].evidence_ids = ['missing']; });
  check(state => { state.result.claims[0].delta = 9007199254740992; });
  check(state => { state.result.claims[0].total_delta = '1e20'; });
  check(state => { state.result.claims[0].causal_claim = true; });
  check(state => { state.result.claims[0].type = 'ratio_contribution'; });
  check(state => { state.result.claims[0].contribution_share = Infinity; });
  check(state => { state.result.claims[0].group = { account: 'hidden' }; });
  check(state => { state.result.outcome = 'insufficient_data'; });
  let called = false;
  check(state => Object.defineProperty(state.result.evidence[0], 'kind', {
    get() { called = true; return 'metric'; },
  }));
  assert.equal(called, false);
});

test('record progress, cancellation, failure and insufficient data without draft claims', () => {
  const request = validateAnalysisRequest(goal, grant);
  for (const status of ['queued', 'running', 'verifying']) {
    assert.equal(validateAnalysisSession({ session_id: 's1', status, budget_usage: usage }, request).status, status);
  }
  const base = { session_id: 's1', budget_usage: usage };
  assert.equal(validateAnalysisSession({ ...base, status: 'cancelled', error: 'CANCELLED' }, request).error, 'CANCELLED');
  assert.equal(validateAnalysisSession({ ...base, status: 'failed', error: 'TIMEOUT' }, request).error, 'TIMEOUT');
  assert.throws(() => validateAnalysisSession({ ...base, status: 'failed', error: 'CANCELLED' }, request), invalid);
  const noClaims = { ...result, outcome: 'insufficient_data', claims: [], evidence: [] };
  assert.deepEqual(validateAnalysisSession({ ...published, result: noClaims }, request).result.claims, []);
  const partial = { ...published, status: 'partial', result: { ...result, outcome: 'partial' } };
  assert.equal(validateAnalysisSession(partial, request).result.outcome, 'partial');
});

test('retain optional document handles only with host permission and keep metric evidence required', () => {
  const reference = {
    run_id: 'run-1', document_id: 'doc-1', document_version: 'a'.repeat(64), chunk_id: 'chunk-1',
    start_offset: 1, end_offset: 8, content_hash: 'c'.repeat(64),
  };
  const document = { evidence_id: 'doc', kind: 'document', manifest_ref: 'manifest', reference };
  const input = { ...published, result: { ...result, evidence: [evidence, document],
    claims: [{ ...claim, evidence_ids: ['metric', 'doc'] }] } };
  assert.throws(() => validateAnalysisSession(input, validateAnalysisRequest(goal, grant)), invalid);
  const request = validateAnalysisRequest({ ...goal, include_document_evidence: true },
    { ...grant, allow_document_evidence: true });
  assert.deepEqual(validateAnalysisSession(input, request).result.evidence[1].reference, reference);
  const docsOnly = { ...input, result: {
    ...input.result, claims: [{ ...claim, evidence_ids: ['doc'] }],
  } };
  assert.throws(() => validateAnalysisSession(docsOnly, request), invalid);
});

const anomalyGoal = {
  goal: 'discover_anomaly', dataset: 'orders', metric: 'sales', time_dimension: 'day',
  baseline_period: { start: '2026-11-01', end_exclusive: '2026-11-08' },
  period: { start: '2026-11-08', end_exclusive: '2026-11-11' },
};
const anomalyGrant = { ...grant, dimensions: ['day', 'month', 'region', 'time'] };
const series = {
  time_dimension: 'day', bucket: 'day', season_length: 1,
  baseline_buckets: 7, baseline_missing: 0, assessment_buckets: 3, assessment_missing: 0, assessed: 3,
  anomalies: [{ period: '2026-11-08', observed: '9007199254740993.10', direction: 'up', score: 5,
    phase_samples: 7, baseline_median: 3.5, baseline_mad: 0.25 }],
  changes: [{ start: '2026-11-08', confirmed_at: '2026-11-10', direction: 'up' }],
  evidence_ids: ['metric', 'assessment'],
};
const seriesRecord = {
  ...published, result: { ...result, claims: [], evidence: [evidence, {
    ...evidence, evidence_id: 'assessment', query_id: 'q2',
  }], series },
};

test('resolve bounded daily or calendar-month scopes for anomaly discovery', () => {
  const request = validateAnalysisRequest(anomalyGoal, anomalyGrant);
  assert.deepEqual(request.allowed_dimensions, ['day']);
  assert.equal(request.bucket, 'day');
  assert.equal(request.season_length, 1);
  assert.deepEqual(anomalyBucketStarts(request.period, request.bucket), ['2026-11-08', '2026-11-09', '2026-11-10']);
  const month = validateAnalysisRequest({ ...anomalyGoal, time_dimension: 'month', season_length: 3,
    baseline_period: { start: '2023-12-01', end_exclusive: '2024-02-01' },
    period: { start: '2024-02-01', end_exclusive: '2024-04-01' },
  }, anomalyGrant);
  assert.equal(month.bucket, 'month');
  assert.equal(month.season_length, 3);
  assert.deepEqual(anomalyBucketStarts(month.period, month.bucket), ['2024-02-01', '2024-03-01']);
  assert.deepEqual(anomalyBucketStarts({
    start: '2024-02-28', end_exclusive: '2024-03-02', timezone: 'UTC',
  }, 'day'), ['2024-02-28', '2024-02-29', '2024-03-01']);
});

test('reject missing permissions, unsupported buckets and misaligned anomaly windows', () => {
  const resolve = changes => validateAnalysisRequest({ ...anomalyGoal, ...changes }, anomalyGrant);
  assert.throws(() => validateAnalysisRequest(anomalyGoal, grant), denied);
  for (const changes of [
    { time_dimension: 'time' }, { time_dimension: 'region' }, { time_dimension: 'month' },
    { season_length: 367 }, { season_length: 0 }, { allowed_dimensions: ['day'] },
    { period: { ...anomalyGoal.period, start: '2026-11-09' } },
    { period: { ...anomalyGoal.period, start: '2026-11-07' } },
  ]) {
    assert.throws(() => resolve(changes), { code: 'INVALID_REQUEST' });
  }
  assert.throws(() => resolve({ baseline_period: { ...anomalyGoal.baseline_period, start: '2024-01-01' } }),
    { code: 'LIMIT_EXCEEDED' });
});

test('publish anchored anomaly observations and validate the complete evidence links', () => {
  const request = validateAnalysisRequest({ ...anomalyGoal, budget: { top_k: 1 } }, anomalyGrant);
  const session = validateAnalysisSession(seriesRecord, request);
  assert.deepEqual(session.result.series, series);
  assert.ok(Object.isFrozen(session.result.series.anomalies[0]));
  assert.equal(session.result.series.anomalies[0].observed, '9007199254740993.10');
  for (const mutate of [
    output => { output.claims = [claim]; },
    output => { output.series.assessment_missing = 2; },
    output => { output.series.baseline_buckets = 8; },
    output => { output.series.anomalies[0].period = '2026-11-11'; },
    output => { output.series.anomalies[0].phase_samples = 4; },
    output => { output.series.anomalies[0].phase_samples = 8; },
    output => { output.series.anomalies[0].score = Infinity; },
    output => { output.series.anomalies[0].score = -5; },
    output => { Object.assign(output.series.anomalies[0], { score: -5, direction: 'down' }); },
    output => { output.series.anomalies[0].baseline_median = Number(series.anomalies[0].observed); },
    output => { output.series.anomalies[0].observed = '9'.repeat(350); },
    output => { output.series.anomalies[0].baseline_mad = -0.5; },
    output => { output.series.anomalies.push({ ...output.series.anomalies[0], period: '2026-11-09' }); },
    output => { output.series.changes[0].confirmed_at = '2026-11-12'; },
    output => { output.series.evidence_ids = ['metric']; },
    output => { output.evidence[1].query_id = output.evidence[0].query_id; },
    output => { delete output.series; },
  ]) {
    const input = structuredClone(seriesRecord);
    mutate(input.result);
    assert.throws(() => validateAnalysisSession(input, request), invalid);
  }
  const zeroMad = structuredClone(seriesRecord);
  zeroMad.result.series.anomalies[0].score = null;
  zeroMad.result.series.anomalies[0].baseline_mad = 0;
  assert.equal(validateAnalysisSession(zeroMad, request).result.series.anomalies[0].score, null);
  assert.throws(() => validateAnalysisSession(seriesRecord, validateAnalysisRequest(goal, grant)), invalid);
});

test('anomaly insufficient-data results retain series metadata only after both reads', () => {
  const request = validateAnalysisRequest(anomalyGoal, anomalyGrant);
  const unassessed = {
    ...seriesRecord, result: { ...seriesRecord.result, outcome: 'insufficient_data', series: {
      ...series, assessed: 0, assessment_missing: 3, anomalies: [], changes: [],
    } },
  };
  assert.equal(validateAnalysisSession(unassessed, request).result.series.assessed, 0);
  assert.throws(() => validateAnalysisSession({ ...unassessed, status: 'partial' }, request), invalid);
  const noReads = { ...seriesRecord, budget_usage: { ...usage, queries: 0, depth: 0 },
    result: { ...result, outcome: 'insufficient_data', claims: [], evidence: [] } };
  assert.equal(validateAnalysisSession(noReads, request).result.series, undefined);
  assert.throws(() => validateAnalysisSession({ ...noReads, budget_usage: usage }, request), invalid);
});

test('published anomalies in one seasonal phase share the same reference statistics', () => {
  const request = validateAnalysisRequest({ ...anomalyGoal, budget: { top_k: 2 } }, anomalyGrant);
  const record = structuredClone(seriesRecord);
  const anomalies = record.result.series.anomalies;
  anomalies.push({ ...anomalies[0], period: '2026-11-09' });
  assert.equal(validateAnalysisSession(record, request).result.series.anomalies.length, 2);
  for (const [field, value] of [['phase_samples', 6], ['baseline_median', 3], ['baseline_mad', 0.5]]) {
    const changed = structuredClone(record);
    changed.result.series.anomalies[1][field] = value;
    assert.throws(() => validateAnalysisSession(changed, request), invalid);
  }
});

test('assessed buckets cannot exceed the supported seasonal reference phases', () => {
  const seasonal = validateAnalysisRequest({
    ...anomalyGoal, season_length: 7, baseline_period: { ...anomalyGoal.baseline_period, start: '2026-10-25' },
  }, anomalyGrant);
  const input = {
    ...seriesRecord, result: { ...seriesRecord.result, series: {
      ...series, baseline_buckets: 14, season_length: 7, anomalies: [], changes: [],
    } },
  };
  assert.throws(() => validateAnalysisSession(input, seasonal), invalid);

  const twoPhases = validateAnalysisRequest({
    ...anomalyGoal, season_length: 2, baseline_period: { ...anomalyGoal.baseline_period, start: '2026-10-29' },
  }, anomalyGrant);
  const incomplete = { ...input, status: 'partial', result: { ...input.result, outcome: 'partial', series: {
    ...input.result.series, baseline_buckets: 10, baseline_missing: 5, season_length: 2, assessed: 2,
  } } };
  assert.equal(validateAnalysisSession(incomplete, twoPhases).result.series.assessed, 2);
  const implausible = {
    ...incomplete, status: 'completed', result: { ...incomplete.result, outcome: 'verified', series: {
      ...incomplete.result.series, assessed: 3,
    } },
  };
  assert.throws(() => validateAnalysisSession(implausible, twoPhases), invalid);
});

test('published anomaly outcome agrees with the number of assessed buckets', () => {
  const request = validateAnalysisRequest(anomalyGoal, anomalyGrant);
  const partial = {
    ...seriesRecord, status: 'partial', result: { ...seriesRecord.result, outcome: 'partial', series: {
      ...series, assessed: 2, changes: [],
    } },
  };
  assert.equal(validateAnalysisSession(partial, request).result.outcome, 'partial');
  assert.throws(() => validateAnalysisSession({
    ...partial, status: 'completed', result: { ...partial.result, outcome: 'verified' },
  }, request), invalid);
  assert.throws(() => validateAnalysisSession({
    ...partial, result: { ...partial.result, series: { ...series } },
  }, request), invalid);
});
