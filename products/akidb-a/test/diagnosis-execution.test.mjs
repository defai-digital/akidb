// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnalysisError, buildRollup, createAnalyticsRuntime, registerDataset } from 'akidb-a';
import { validateAnalysisRequest } from '../src/analysis-contracts.mjs';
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
      } else {
        const { result } = await execution.execute(request.period, []);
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
