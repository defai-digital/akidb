// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateAnalysisRequest, validateAnalysisSession } from '../src/analysis-contracts.mjs';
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
