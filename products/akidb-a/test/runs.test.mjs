// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentRuns, AnalysisError, analyzeRuns, profileRuns } from 'akidb-a';
import { host, request, snapshot } from './support/runs.mjs';

const total = { ...request, group_by: [] };
const answer = {
  valid_schema: true, invalid: 0n, conflicts: 0n, output_rows: 1n,
  level_id: 0n, wins: 2n, runs: 10n,
};
const respond = (row = {}) => async () => [{ ...answer, ...row }];

test('authorize the exact profile separately, without exposing unapproved samples', async () => {
  const { dataset, period, mode, budget } = request;
  const plan = { dataset, period, mode, budget, field: 'model_id' };
  const read = respond({ model_id: null, wins: 0n });
  const result = await profileRuns(plan, {
    authorize(approved, signal, operation) {
      if (operation !== 'profile' || approved.metrics.join() !== 'run_count' ||
          approved.group_by.join() !== 'model_id' || approved.rollup) return null;
      return host(read).authorize();
    },
  });
  assert.deepEqual(result.warnings, ['ALL_VALUES_MISSING']);
  assert.equal(result.profile.missing, '10');
  assert.equal(result.profile.distinct, '0');
  await assert.rejects(profileRuns(plan, host(read, { dimensions: [] })), { code: 'ACCESS_DENIED' });
  await assert.rejects(profileRuns(plan, host(read, { metrics: ['success_rate'] })), { code: 'ACCESS_DENIED' });
  await assert.rejects(profileRuns({ ...plan, field: 'run_id' }, host(read)), { code: 'UNKNOWN_DIMENSION' });
  await assert.rejects(profileRuns({ ...plan, sample: 10 }, host(read)), { code: 'INVALID_REQUEST' });
});

test('v1 catalog is immutable, returned provenance contains no SQL, workspace or private columns', async () => {
  assert.equal(agentRuns.metrics.success_rate.rounding, 'half_even');
  assert.throws(() => { agentRuns.metrics.run_count.unit = 'attempts'; }, TypeError);
  assert.throws(() => agentRuns.dimensions.push('run_id'), TypeError);
  const workspace_id = "private' OR true --";
  const result = await analyzeRuns(total, host(async (sql, bindings) => {
    assert.ok(!sql.includes(workspace_id) && !sql.includes('2026-11-01'));
    assert.deepEqual(bindings, [workspace_id, 8n, '2026-11-01', '2026-12-01', 1001n]);
    assert.match(sql, /^WITH /);
    return [{ ...answer, secret: 'hidden-credential' }];
  }, { workspace_id }));
  assert.deepEqual(result.rows, [{ success_rate: '0.20000000', run_count: '10' }]);
  assert.deepEqual(result.source, {
    dataset: 'agent_runs', version: 1, snapshot_id: snapshot.id,
    observed_at: snapshot.observed_at, cutoff_revision: '8', complete: true,
  });
  assert.equal(result.cache, 'disabled');
  assert.ok(result.elapsed_ms >= 0 && result.exact && result.query_id.length === 36);
  assert.doesNotMatch(JSON.stringify(result), /hidden-credential|private|SELECT|workspace_id/);
});

test('retain BIGINT precision and round final ratios to eight places with ties to even', async () => {
  for (const [wins, runs, rate] of [
    [0n, 0n, null], [0n, 9n, '0.00000000'], [1n, 1n, '1.00000000'], [1n, 9n, '0.11111111'],
    [1n, 200000000n, '0.00000000'], [3n, 200000000n, '0.00000002'], [5n, 200000000n, '0.00000002'],
    [999999999n, 1000000000n, '1.00000000'], [9007199254740993n, 18014398509481986n, '0.50000000'],
    [1n, 9223372036854775807n, '0.00000000'],
  ]) {
    const { rows } = await analyzeRuns(total, host(respond({ wins, runs })));
    assert.deepEqual(rows, [{ success_rate: rate, run_count: String(runs) }]);
  }
});

test('reject untrusted dataset, projections, SQL, policy, periods and budgets before authorization', async () => {
  let authorized = 0;
  const owner = { authorize() { authorized++; } };
  const bad = [
    null, [], { sql: 'SELECT ...' }, { sourceSql: 'FROM other' }, { path: '/tmp/db' },
    { evidence: ['doc'] }, { workspace_id: 'other' }, { dataset: 'other' },
    { snapshot }, { group_by: ['model_id', 'model_id'] }, { group_by: 'agent_id' },
    { metrics: [] }, { metrics: ['run_count', 'run_count'] },
    { mode: 'approximate' }, { rollup: 'true' }, { group_by: [], rollup: true },
    ...['2026-11-31', '2026-02-29', '0000-03-01', 'today', '', '2026-11-01T00:00:00Z',
      '2026-12-01', '2026-12-02'].map(start => ({ period: { ...request.period, start } })),
    { period: { ...request.period, timezone: 'Asia/Tokyo' } },
    { period: { ...request.period, filter: true } }, { budget: {} },
    ...[0, -1, null, true, 0.5, NaN, '10'].flatMap(value =>
      ['timeout_ms', 'max_rows'].map(key => ({ budget: { ...request.budget, [key]: value } }))),
  ];
  for (const fields of bad) {
    const query = fields === null || Array.isArray(fields) ? fields : { ...request, ...fields };
    await assert.rejects(analyzeRuns(query, owner), { code: 'INVALID_REQUEST' });
  }
  for (const metric of ['constructor', '__proto__', 'unknown', 'wins', 'sum(cost)', 1, null]) {
    await assert.rejects(analyzeRuns({ ...request, metrics: [metric] }, owner), { code: 'UNKNOWN_METRIC' });
  }
  for (const group_by of [['run_id'], ['day; SELECT 1'], ['toString'], Array(1)]) {
    await assert.rejects(analyzeRuns({ ...request, group_by }, owner), { code: 'UNKNOWN_DIMENSION' });
  }
  await assert.rejects(analyzeRuns({ ...request, budget: { max_rows: 10_001, timeout_ms: 1 } }, owner),
    { code: 'LIMIT_EXCEEDED' });
  assert.equal(authorized, 0);
});

test('require a new grant for each read and keep the plan stable while awaiting authorization', async () => {
  const input = structuredClone(request);
  let reads = 0;
  const granted = host(async () => {
    reads++;
    return [{ ...answer, model_id: 'A' }];
  }).authorize();
  let authorized = 0;
  const owner = {
    async authorize(plan) {
      authorized++;
      assert.ok(Object.isFrozen(plan) && Object.isFrozen(plan.group_by) && Object.isFrozen(plan.period));
      return authorized === 1 ? granted : null;
    },
  };
  const pending = analyzeRuns(input, owner);
  input.group_by[0] = 'not_approved';
  input.period.start = '1999-01-01';
  const result = await pending;
  assert.deepEqual(result.plan.group_by, ['model_id']);
  assert.deepEqual(result.plan.period, request.period);
  await assert.rejects(analyzeRuns(request, owner), { code: 'ACCESS_DENIED' });
  assert.equal(authorized, 2);
  assert.equal(reads, 1);
});

test('fail closed on missing scope, partial sources, invalid versions and stricter host budgets', async () => {
  let reads = 0;
  const read = () => { reads++; };
  for (const grant of [
    { metrics: ['run_count'] }, { dimensions: [] }, { workspace_id: '' }, { workspace_id: '\ud800' },
    { budget: { max_rows: 1, timeout_ms: 1 } }, { read: null },
  ]) {
    await assert.rejects(analyzeRuns(request, host(read, grant)), { code: 'ACCESS_DENIED' });
  }
  for (const field of [{ complete: false }, { complete: null }]) {
    await assert.rejects(analyzeRuns(request, host(read, { snapshot: { ...snapshot, ...field } })),
      { code: 'INCOMPLETE_SOURCE' });
  }
  for (const field of [
    { id: '' }, { cutoff_revision: 2 }, { cutoff_revision: -1n }, { cutoff_revision: 2n ** 63n },
    { observed_at: '2026-02-29T00:00:00Z' }, { observed_at: '2026-11-12' },
  ]) {
    await assert.rejects(analyzeRuns(request, host(read, { snapshot: { ...snapshot, ...field } })),
      { code: 'INVALID_SOURCE' });
  }
  for (const limit of [{ max_rows: 999 }, { timeout_ms: 1 }]) {
    const budget = { ...request.budget, max_bytes: 4096, ...limit };
    await assert.rejects(analyzeRuns(request, host(read, { budget })), { code: 'LIMIT_EXCEEDED' });
  }
  assert.equal(reads, 0);
  await assert.rejects(analyzeRuns(total, host(respond(), { budget: { ...request.budget, max_bytes: 10 } })),
    { code: 'LIMIT_EXCEEDED' });
});

test('do not convert lossy, truncated or malformed output into a successful result', async () => {
  for (const row of [
    { runs: 10 }, { wins: '2' }, { wins: -1n }, { wins: 11n }, { runs: 2n ** 63n },
    { level_id: 7n }, { output_rows: 2n }, { output_rows: 0n }, { conflicts: null },
  ]) {
    await assert.rejects(analyzeRuns(total, host(respond(row))), { code: 'INVALID_RESULT' });
  }
  await assert.rejects(analyzeRuns(total, host(async () => [])), { code: 'INVALID_RESULT' });
  const duplicate = { ...answer, model_id: 'A', output_rows: 2n };
  await assert.rejects(analyzeRuns(request, host(async () => [duplicate, duplicate])), { code: 'INVALID_RESULT' });
  await assert.rejects(analyzeRuns(total, host(respond({ output_rows: 1001n }))), { code: 'LIMIT_EXCEEDED' });
  await assert.rejects(analyzeRuns(total, host(async () => { throw new Error('secret: source SQL'); })),
    error => error instanceof AnalysisError && error.message === 'EXECUTION_FAILED' && !error.cause);
});

test('cancellation and timeout stop the owner, including a late authorization or late reply', async t => {
  const before = new AbortController();
  before.abort('private');
  let grants = 0;
  await assert.rejects(analyzeRuns(request, { signal: before.signal, authorize() { grants++; } }), { code: 'CANCELLED' });
  assert.equal(grants, 0);

  const caller = new AbortController();
  const ready = Promise.withResolvers();
  let aborted = false;
  const reading = analyzeRuns(total, {
    signal: caller.signal,
    ...host((sql, values, signal) => new Promise(resolve => {
      signal.addEventListener('abort', () => { aborted = true; resolve([answer]); });
      ready.resolve();
    })),
  });
  await ready.promise;
  caller.abort();
  await assert.rejects(reading, { code: 'CANCELLED' });
  assert.ok(aborted);

  // Expire each request in the intended phase even on a busy test worker.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const authorizing = Promise.withResolvers();
  const late = Promise.withResolvers();
  let reads = 0;
  const pendingGrant = analyzeRuns(total, { authorize(_plan, signal) {
    authorizing.resolve(signal);
    return late.promise;
  } });
  const grantSignal = await authorizing.promise;
  assert.equal(grantSignal.aborted, false);
  t.mock.timers.tick(total.budget.timeout_ms);
  await assert.rejects(pendingGrant, { code: 'TIMEOUT' });
  assert.equal(grantSignal.reason.code, 'TIMEOUT');
  late.resolve(host(() => { reads++; }).authorize());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 0);

  const entered = Promise.withResolvers();
  const pendingRead = analyzeRuns(total, host((sql, values, signal) => {
    entered.resolve(signal);
    return new Promise(() => {});
  }));
  const readSignal = await entered.promise;
  assert.equal(readSignal.aborted, false);
  t.mock.timers.tick(total.budget.timeout_ms);
  await assert.rejects(pendingRead, { code: 'TIMEOUT' });
  assert.equal(readSignal.reason.code, 'TIMEOUT');
});

test('a cancelled authorization that rejects still reports cancellation', async () => {
  const caller = new AbortController();
  const pending = analyzeRuns(request, {
    signal: caller.signal,
    authorize: (plan, signal) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('private policy error')));
    }),
  });
  caller.abort();
  await assert.rejects(pending, { code: 'CANCELLED' });
});

test('distinguish busy readers from exhausted budgets without retrying or exposing owner errors', async () => {
  for (const [cause, code] of [
    ['BUSY', 'OWNER_BUSY'], ['OWNER_BUSY', 'OWNER_BUSY'],
    ['CAPACITY', 'LIMIT_EXCEEDED'], ['DEADLINE', 'TIMEOUT'],
    ['CANCELLED', 'CANCELLED'], ['UNAVAILABLE', 'EXECUTION_FAILED'],
  ]) {
    let reads = 0;
    const grant = host(async () => {
      if (++reads === 1) return [answer];
      throw Object.assign(new Error('private owner details'), { code: cause });
    }, { run_partitions: 3 });
    await assert.rejects(analyzeRuns(total, grant), error =>
      error instanceof AnalysisError && error.code === code && error.message === code && !error.cause);
    assert.equal(reads, 2);
  }
  await assert.rejects(analyzeRuns(total, {
    authorize() { throw Object.assign(new Error('policy unavailable'), { code: 'BUSY' }); },
  }), { code: 'ACCESS_DENIED' });

  const caller = new AbortController();
  let calls = 0;
  const owner = host(() => {
    if (++calls === 2) {
      caller.abort();
      throw Object.assign(new Error('late refusal'), { code: 'BUSY' });
    }
    return [answer];
  }, { run_partitions: 3 });
  await assert.rejects(analyzeRuns(total, { ...owner, signal: caller.signal }), { code: 'CANCELLED' });
  assert.equal(calls, 2);
  assert.deepEqual((await analyzeRuns(total, owner)).rows, [{ run_count: '30', success_rate: '0.20000000' }]);
  assert.equal(calls, 5);
});

test('enforce combined budgets across partitions and discard earlier answers on failure', async () => {
  for (const run_partitions of [0, -1, 0.5, 65]) {
    await assert.rejects(analyzeRuns(total, host(respond(), { run_partitions })), { code: 'LIMIT_EXCEEDED' });
  }
  const plan = { ...request, budget: { ...request.budget, max_rows: 1 } };
  await assert.rejects(analyzeRuns(plan, host(async (sql, args) =>
    [{ ...answer, model_id: String(args[3]) }], { run_partitions: 2 })), { code: 'LIMIT_EXCEEDED' });
  let reads = 0;
  await assert.rejects(analyzeRuns(total, host(async () => {
    if (++reads === 2) throw new Error('unavailable');
    return [answer];
  }, { run_partitions: 4 })), { code: 'EXECUTION_FAILED' });
  assert.equal(reads, 2);
  const overflow = host(respond({ runs: 9223372036854775807n }), { run_partitions: 2 });
  await assert.rejects(analyzeRuns(total, overflow), { code: 'INVALID_RESULT' });
});
