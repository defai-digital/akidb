// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnalysisError, buildRollup, createAnalyticsRuntime, registerDataset } from 'akidb-a';
import { validateAnalysisRequest } from '../src/analysis-contracts.mjs';
import { analyzeRatioComponents } from '../src/analysis.mjs';
import { createDiagnosisExecution } from '../src/diagnosis-execution.mjs';
import { common, definition, model, policy } from './support/catalog.mjs';

const goal = {
  goal: 'diagnose_change', dataset: 'orders', metric: 'sales', allowed_dimensions: ['region'],
  period: common.period,
};
const row = {
  valid_source: true, valid_grain: true, valid_relationships: true,
  output_rows: 1n, level_id: 0n, m0_0: '5.00',
};
const reuse = { principal_id: 'reader', policy_version: 'p1', source_version: 's1', data_revision: '1' };
const grantOf = (read, overrides) => ({
  ...policy, dataset: model, read, reuse, budget: { ...policy.budget, max_rows: 2 }, ...overrides,
});

test('guard each fresh grant and preserve exact-result reuse and the logical query cap', async () => {
  let reads = 0;
  let authorizations = 0;
  const initial = grantOf(async () => { reads++; return [row]; }, {
    constraints: [...policy.constraints, { column: 'status', op: 'eq', value: 'paid' }],
  });
  const runtime = createAnalyticsRuntime({ cache_bytes: 65_536 });
  const host = runtime.host({ authorize(plan, signal, operation) {
    authorizations++;
    assert.equal(operation, 'analyze');
    assert.equal(signal.aborted, false);
    assert.equal(plan.budget.max_rows, 1);
    return { ...initial, constraints: initial.constraints.toReversed() };
  } });
  const request = validateAnalysisRequest({ ...goal, budget: { max_queries: 2 } }, initial);
  const execution = createDiagnosisExecution(model, request, host, 'manifest', undefined, initial);
  try {
    const first = await execution.execute(request.period, []);
    const second = await execution.execute(request.period, []);
    assert.deepEqual(second.result.rows, first.result.rows);
    assert.equal(first.result.cache, 'miss');
    assert.equal(second.result.cache, 'hit');
    assert.notEqual(second.evidence.query_id, first.evidence.query_id);
    assert.equal(second.evidence.query_fingerprint, first.evidence.query_fingerprint);
    assert.equal(execution.usage().queries, 2);
    await assert.rejects(execution.execute(request.period, []), { code: 'LIMIT_EXCEEDED' });
    assert.equal(authorizations, 2);
    assert.equal(reads, 1);
  } finally {
    execution.close();
    await runtime.close();
  }
});

test('branch scope requires an exact prefix and fingerprints full predicates without exposing values', async () => {
  const plans = [];
  const initial = grantOf(async () => [{ ...row, d0: 'paid' }]);
  const host = { authorize: plan => { plans.push(plan); return initial; } };
  const request = validateAnalysisRequest({ ...goal, allowed_dimensions: ['region', 'status', 'account'],
    drill_down: true, budget: { max_depth: 2 } }, initial);
  const execution = createDiagnosisExecution(model, request, host, 'manifest', undefined, initial);
  try {
    for (const [dimension, path, code] of [
      ['status', undefined, 'ACCESS_DENIED'], ['status', {}, 'INVALID_REQUEST'],
      ['status', { region: null, status: 'late' }, 'INVALID_REQUEST'],
      ['account', { region: 'West', status: 'late' }, 'LIMIT_EXCEEDED'],
    ]) {
      await assert.rejects(execution.execute(request.period, [dimension], { path }), { code });
    }
    assert.equal(execution.usage().queries, 0);
    assert.equal(plans.length, 0);
    const query = region => execution.execute(request.period, ['status'], { path: { region } });
    const a = await query('West');
    const b = await query('East');
    const c = await query('West');
    assert.notEqual(a.evidence.query_fingerprint, b.evidence.query_fingerprint);
    assert.equal(a.evidence.query_fingerprint, c.evidence.query_fingerprint);
    assert.deepEqual(a.result.plan, b.result.plan);
    assert.doesNotMatch(JSON.stringify([a, b, c]), /West|East/);
    assert.deepEqual(plans.map(plan => plan.filters[0].value), ['West', 'East', 'West']);
  } finally {
    execution.close();
  }
});

test('refuse drift in the initial scope before dispatching an owner read', async () => {
  const initial = grantOf(async () => assert.fail('read an unpinned scope'));
  const request = validateAnalysisRequest(goal, initial);
  for (const [changed, code] of [
    [{ workspace_id: 'other' }, 'ACCESS_DENIED'],
    [{ constraints: [] }, 'ACCESS_DENIED'],
    [{ reuse: undefined }, 'ACCESS_DENIED'],
    [{ reuse: { ...reuse, data_revision: '2' } }, 'ACCESS_DENIED'],
    [{ snapshot: { ...initial.snapshot, coverage: { start: goal.period.start,
      end_exclusive: goal.period.end_exclusive } } }, 'ACCESS_DENIED'],
    [{ snapshot: { ...initial.snapshot, id: 'different' } }, 'INVALID_SOURCE'],
    [{ snapshot: { ...initial.snapshot, observed_at: '2026-12-01T00:00:02Z' } }, 'INVALID_SOURCE'],
    [{ snapshot: { ...initial.snapshot, complete: false } }, 'INCOMPLETE_SOURCE'],
  ]) {
    const host = { authorize: () => ({ ...initial, ...changed }) };
    const execution = createDiagnosisExecution(model, request, host, 'manifest', undefined, initial);
    try {
      await assert.rejects(execution.execute(request.period, []), { code });
    } finally {
      execution.close();
    }
  }
});

test('forward the pinned metadata even when the host reuses a mutable grant', async () => {
  const initial = grantOf(async () => [row]);
  const request = validateAnalysisRequest(goal, initial);
  const mutable = { ...initial, snapshot: { ...initial.snapshot }, reuse: { ...initial.reuse } };
  Object.defineProperty(mutable, 'owner_metadata', { enumerable: true,
    get() {
      queueMicrotask(() => {
        mutable.snapshot.id = 'new-snapshot';
        mutable.reuse.data_revision = '2';
      });
      return 'owner';
    },
  });
  const execution = createDiagnosisExecution(model, request, { authorize: () => mutable },
    'manifest', undefined, initial);
  try {
    const { result } = await execution.execute(request.period, []);
    assert.equal(mutable.snapshot.id, 'new-snapshot');
    assert.equal(result.source.snapshot_id, initial.snapshot.id);
  } finally {
    execution.close();
  }
});

test('charge each physical rollup fallback read against the shared query cap', async () => {
  const dataset = registerDataset({ ...definition,
    rollups: { daily: { version: 1, dimensions: ['day'], metrics: ['sales'] } } });
  let reads = 0;
  const owner = grantOf(async sql => {
    reads++;
    if (sql.includes('main."akidb_a_')) throw new Error('unavailable rollup');
    return [row];
  }, { dataset });
  const receipt = await buildRollup(dataset, {
    rollup: 'daily', budget: { max_rows: 2, timeout_ms: 5000 },
  }, { authorize: () => ({ ...owner,
    transaction: async compile => compile(async sql => sql.startsWith('SELECT count(*)') ? [{ total: 1n }] : [row]),
  }) });
  const initial = { ...owner, rollups: [receipt] };
  for (const limit of [1, 2]) {
    const request = validateAnalysisRequest({ ...goal, budget: { max_queries: limit } }, initial);
    const execution = createDiagnosisExecution(dataset, request, { authorize: () => initial },
      'manifest', undefined, initial);
    const previousReads = reads;
    try {
      if (limit === 1) {
        await assert.rejects(execution.execute(request.period, []), { code: 'LIMIT_EXCEEDED' });
        assert.equal(execution.queryCapReached(), true);
      } else {
        const { result } = await execution.execute(request.period, []);
        assert.equal(execution.queryCapReached(), false);
        assert.deepEqual(result.acceleration, { rollup: null, reason: 'UNAVAILABLE' });
      }
      assert.equal(reads - previousReads, limit);
      assert.equal(execution.usage().queries, limit);
    } finally {
      execution.close();
    }
  }
});

test('preserve the session timeout reason when the lower-level read sees cancellation', async () => {
  const abort = new AbortController();
  const initial = grantOf(async () => {
    abort.abort(new AnalysisError('TIMEOUT'));
    return [row];
  });
  const request = validateAnalysisRequest(goal, initial);
  const execution = createDiagnosisExecution(model, request, { authorize: () => initial },
    'manifest', abort.signal, initial);
  try {
    await assert.rejects(execution.execute(request.period, []), { code: 'TIMEOUT' });
  } finally {
    execution.close();
  }
});

test('read exact ratio leaves through the existing query and cache without changing normal results', async () => {
  let reads = 0;
  let authorizations = 0;
  const numerator = '9007199254740993.01';
  const initial = grantOf(async () => {
    reads++;
    const group = { ...row, output_rows: 3n };
    return [
      { ...group, d0: 'East', m0_0: numerator, m0_1: '3' },
      { ...group, d0: 'West', m0_0: '1.23', m0_1: '0' },
      { ...group, d0: null, m0_0: null, m0_1: '-2' },
    ];
  }, { budget: { ...policy.budget, max_rows: 3 } });
  const runtime = createAnalyticsRuntime({ cache_bytes: 65_536 });
  const host = runtime.host({ authorize: () => { authorizations++; return initial; } });
  const ratioGoal = { ...goal, metric: 'per_unit' };
  const denied = validateAnalysisRequest(ratioGoal, initial);
  const restricted = createDiagnosisExecution(model, denied, host, 'manifest', undefined, initial);
  try {
    await assert.rejects(restricted.execute(denied.period, ['region'], { ratioComponents: true }),
      { code: 'ACCESS_DENIED' });
    assert.equal(restricted.usage().queries, 0);
  } finally {
    restricted.close();
  }
  const request = validateAnalysisRequest(ratioGoal, { ...initial, allow_ratio_contributions: true });
  const execution = createDiagnosisExecution(model, request, host, 'manifest', undefined, initial);
  try {
    const plain = await execution.execute(request.period, ['region']);
    const privateResult = await execution.execute(request.period, ['region'], { ratioComponents: true });
    assert.equal(Object.hasOwn(plain.result, 'ratio_components'), false);
    assert.equal(privateResult.result.cache, 'hit');
    assert.deepEqual(privateResult.result.rows, plain.result.rows);
    assert.deepEqual(privateResult.result.ratio_components, [
      { numerator, denominator: '3' },
      { numerator: '1.23', denominator: '0' },
      { numerator: null, denominator: '-2' },
    ]);
    assert.deepEqual(privateResult.result.rows.map(result => result.per_unit), ['3002399751580331.00333333', null, null]);
    assert.equal(privateResult.evidence.query_fingerprint, plain.evidence.query_fingerprint);
    assert.doesNotMatch(JSON.stringify(privateResult.evidence), /9007199254740993|numerator|denominator|SELECT/i);
    assert.equal(execution.usage().queries, 2);
    assert.equal(authorizations, 2);
    assert.equal(reads, 1);
  } finally {
    execution.close();
    await runtime.close();
  }
});

test('bind ratio leaf mode to exact detail plans and count the extended result against the byte limit', async () => {
  const input = { ...common, metrics: ['per_unit'], group_by: [] };
  const read = async () => [{ ...row, m0_0: '9007199254740993.01', m0_1: '2' }];
  const initial = grantOf(read, { budget: { ...policy.budget } });
  const full = await analyzeRatioComponents(model, input, { authorize: () => initial });
  const { ratio_components, ...publicFields } = full;
  assert.deepEqual(ratio_components, [{ numerator: '9007199254740993.01', denominator: '2' }]);
  const tight = { ...initial, budget: {
    ...initial.budget, max_bytes: Buffer.byteLength(JSON.stringify(publicFields)) + 8,
  } };
  await assert.rejects(analyzeRatioComponents(model, input, { authorize: () => tight }),
    { code: 'LIMIT_EXCEEDED' });
  const noAuthorization = { authorize: () => assert.fail('unsupported mode must not authorize') };
  for (const unsupported of [
    { ...input, metrics: ['sales'] },
    { ...input, metrics: ['per_unit', 'sales'] },
    { ...input, group_by: ['region'], grouping: 'rollup' },
  ]) {
    await assert.rejects(analyzeRatioComponents(model, unsupported, noAuthorization), { code: 'INVALID_REQUEST' });
  }
});
