// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { analyzeRuns, createAnalyticsRuntime, profileRuns } from 'akidb-a';
import { runManaged } from '../src/runtime.mjs';
import { host, request, snapshot } from './support/runs.mjs';

const total = { ...request, group_by: [] };
const answer = {
  valid_schema: true, invalid: 0n, conflicts: 0n, output_rows: 1n, level_id: 0n,
  wins: 2n, runs: 10n,
};
const reuse = {
  principal_id: 'reader', policy_version: 'rules-2', source_version: 'runs-1', data_revision: '8',
};
const caching = { cache_bytes: 65536 };
const owner = (runtime, read, grant = {}) => runtime.host(host(read, { reuse, ...grant }));
// A substring can retain a two-byte backing store even when all its characters are ASCII.
const literal = 'a-customer-number-1234567890';
const sliced = ('漢' + literal).slice(1);

test('validate runtime options and require explicit host and grant opt-in', async () => {
  for (const options of [null, [], { max_concurrent: 0 }, { max_queued: -1 }, { max_queued: NaN },
    { cache_bytes: 1.5 }, { max_concurrent: 2 ** 53 }, { cache_byte: 0 }]) {
    assert.throws(() => createAnalyticsRuntime(options), { code: 'INVALID_REQUEST' });
  }
  const plain = createAnalyticsRuntime();
  const enabled = createAnalyticsRuntime(caching);
  let reads = 0;
  const read = async () => { reads++; return [answer]; };
  const managed = owner(plain, read);
  assert.throws(() => enabled.host(managed), { code: 'INVALID_REQUEST' });
  for (const h of [host(read, { reuse }), managed, enabled.host(host(read))]) {
    assert.equal((await analyzeRuns(total, h)).cache, 'disabled');
  }
  assert.equal(reads, 3);
  for (const scope of [null, { ...reuse, policy_version: null }, { ...reuse, principal_id: ' ' },
    { ...reuse, source_version: 'a\0b' }, { ...reuse, data_revision: 4n }, Object.create(reuse),
    { ...reuse, get data_revision() { return '8'; } }]) {
    await assert.rejects(analyzeRuns(total, owner(enabled, read, { reuse: scope })), { code: 'ACCESS_DENIED' });
  }
  assert.equal(reads, 3);
  assert.equal(enabled.health().cache_entries, 0);
});

test('reauthorize before reuse, validate budgets and suppress untrusted or revoked results', async () => {
  const runtime = createAnalyticsRuntime(caching);
  const raw = { ...answer, runs: 9007199254740993n, internal: 'private' };
  let grants = 0;
  let reads = 0;
  const grant = host(async () => { reads++; return [raw]; }, { reuse }).authorize();
  let current = grant;
  const guarded = runtime.host({
    authorize() { grants++; return current; },
  });
  const a = await analyzeRuns(total, guarded);
  assert.equal(a.cache, 'miss');
  a.rows[0].run_count = 'mutated by caller';
  raw.runs = 100n;
  const b = await analyzeRuns(total, guarded);
  assert.equal(b.cache, 'hit');
  assert.equal(b.rows[0].run_count, '9007199254740993');
  assert.notEqual(a.query_id, b.query_id);
  assert.equal(grants, 2);
  assert.equal(reads, 1);
  assert.doesNotMatch(JSON.stringify([b, runtime.health()]), /private|reader|rules-2|cedar|SELECT/);
  current = { ...grant, budget: { ...grant.budget, max_rows: 1 } };
  await assert.rejects(analyzeRuns(total, guarded), { code: 'LIMIT_EXCEEDED' });
  current = { ...grant, metrics: ['success_rate'] };
  await assert.rejects(analyzeRuns(total, guarded), { code: 'ACCESS_DENIED' });
  assert.equal(runtime.health().cache_entries, 0);
  current = grant;
  assert.equal((await analyzeRuns(total, guarded)).rows[0].run_count, '100');
  current = { ...grant, snapshot: { ...snapshot, complete: false } };
  await assert.rejects(analyzeRuns(total, guarded), { code: 'INCOMPLETE_SOURCE' });
  assert.equal(runtime.health().cache_entries, 0);
  current = null;
  await assert.rejects(analyzeRuns(total, guarded), { code: 'ACCESS_DENIED' });
  assert.equal(grants, 7);
  assert.equal(reads, 2);
  assert.equal(runtime.health().hits, 1);
});

test('scope cached reads by authorized workspace, principal, policy, version and cutoff', async () => {
  const runtime = createAnalyticsRuntime(caching);
  let reads = 0;
  const read = async () => [{ ...answer, runs: BigInt(10 + ++reads) }];
  const invoke = grant => analyzeRuns(total, owner(runtime, read, grant));
  for (const grant of [
    { workspace_id: 'CEDAR' },
    ...Object.keys(reuse).map(key => ({ reuse: { ...reuse, [key]: reuse[key] + '-new' } })),
    { snapshot: { ...snapshot, id: 'other' } },
    { snapshot: { ...snapshot, cutoff_revision: 9n } },
    { snapshot: { ...snapshot, observed_at: '2026-12-01T01:00:01Z' } },
    { dimensions: ['model_id'] },
    { budget: { max_rows: 1000, timeout_ms: 30_000, max_bytes: 128 * 1024 } },
  ]) {
    runtime.clear();
    const first = await invoke({});
    assert.equal((await invoke({})).cache, 'hit');
    const changed = await invoke(grant);
    assert.equal(changed.cache, 'miss');
    assert.notDeepEqual(changed.rows, first.rows);
  }
  assert.equal(reads, 20);
});

test('correction, deletion and policy changes retire the previous version at the same cutoff', async () => {
  for (const key of ['data_revision', 'source_version', 'policy_version']) {
    const runtime = createAnalyticsRuntime(caching);
    for (const [version, runs] of [[reuse[key], 10n], ['corrected', 4n], ['deleted', 0n], [reuse[key], 2n]]) {
      const read = async () => [{ ...answer, runs, wins: 0n }];
      const result = await analyzeRuns(total, owner(runtime, read, { reuse: { ...reuse, [key]: version } }));
      assert.equal(result.cache, 'miss');
      assert.equal(result.rows[0].run_count, String(runs));
      assert.equal(runtime.health().cache_entries, 1);
    }
  }
});

test('equal strings share one cache scope and retire prior versions regardless of backing storage', async () => {
  assert.equal(sliced, literal);
  for (const key of ['workspace_id', ...Object.keys(reuse)]) {
    const runtime = createAnalyticsRuntime(caching);
    let reads = 0;
    const read = async () => [{ ...answer, runs: BigInt(10 + ++reads) }];
    async function invoke(value, corrected = false) {
      const grant = { reuse: { ...reuse } };
      if (key === 'workspace_id') grant.workspace_id = value;
      else grant.reuse[key] = value;
      if (corrected) {
        const version = key === 'workspace_id' || key === 'principal_id' ? 'data_revision' : key;
        grant.reuse[version] = '9';
      }
      const result = await analyzeRuns(total, owner(runtime, read, grant));
      return [result.cache, result.rows[0].run_count, runtime.health().cache_entries];
    }
    assert.deepEqual([
      await invoke(literal), await invoke(sliced), await invoke(sliced, true), await invoke(literal),
    ], [['miss', '11', 1], ['hit', '11', 1], ['miss', '12', 1], ['miss', '13', 1]], key);
  }
});

test('profile and analysis reauthorize separately even for an identical query', async () => {
  const runtime = createAnalyticsRuntime(caching);
  const { dataset, period, mode, budget } = request;
  const view = { dataset, period, mode, budget, field: 'model_id' };
  const chart = { ...request, metrics: ['run_count'] };
  const operations = [];
  const guarded = runtime.host({
    authorize(plan, signal, operation) {
      operations.push(operation);
      return host(async () => [{ ...answer, model_id: null }], { reuse }).authorize();
    },
  });
  assert.equal((await analyzeRuns(chart, guarded)).cache, 'miss');
  assert.equal((await profileRuns(view, guarded)).cache, 'miss');
  assert.equal((await profileRuns(view, guarded)).cache, 'hit');
  assert.deepEqual(operations, ['analyze', 'profile', 'profile']);
});

test('vary plan, catalog, operator, SQL and typed parameters independently', async () => {
  // Some alternatives (e.g. non-UTC periods) are deliberately unavailable to
  // agent requests. Exercise the common execution hook below the compiler.
  const runtime = createAnalyticsRuntime(caching);
  const guarded = owner(runtime, async () => [{ exact: 9007199254740993n }]);
  const signal = new AbortController().signal;
  const base = {
    plan: { dimensions: ['a', 'b'], metrics: ['n'], timezone: 'UTC', exact: true },
    catalog: { grain: ['id'], schema: { id: 'BIGINT' }, metric_version: 1, operator_version: 1 },
    source: { dataset: 'example', version: 1, complete: true, snapshot_id: 'example-1' },
    sql: 'SELECT ? AS n', bindings: [1n],
  };
  function invoke({ plan, catalog, source, sql, bindings }) {
    return runManaged(guarded, signal, async session => {
      const grant = await guarded.authorize(plan, signal, 'example');
      const access = { workspace: 'test', source, read: grant.read };
      session.prepare(access, plan, grant, 'example', catalog);
      const rows = await access.read(sql, bindings, signal);
      assert.equal(rows[0].exact, 9007199254740993n);
      rows[0].exact = -1n;
      return session.cache;
    });
  }
  assert.equal(await invoke(base), 'miss');
  const reversed = Object.fromEntries(Object.entries(base.plan).reverse());
  assert.equal(await invoke({ ...base, plan: reversed }), 'hit');
  for (const [field, changes] of Object.entries({
    plan: [{ dimensions: ['b', 'a'] }, { metrics: ['n', 'sum'] }, { timezone: 'JST' }, { exact: false }],
    catalog: [{ grain: ['run_id'] }, { schema: { id: 'VARCHAR' } }, { metric_version: 2 }, { operator_version: 2 }],
    source: [{ version: 2 }, { dataset: 'different' }],
  })) {
    for (const changed of changes) {
      assert.equal(await invoke({ ...base, [field]: { ...base[field], ...changed } }), 'miss');
    }
  }
  assert.equal(await invoke({ ...base, sql: 'SELECT ? AS count' }), 'miss');
  for (const bindings of [
    ['1'], [1], [2n], [0n], [0], [-0], [false], [undefined], [null], Array(1), [],
    [NaN], ['NaN'], [Infinity], [-Infinity], [9007199254740992n], [9007199254740993n],
  ]) {
    assert.equal(await invoke({ ...base, bindings }), 'miss');
    assert.equal(await invoke({ ...base, bindings }), 'hit');
  }
  const equivalent = text => ({
    ...base, plan: { ...base.plan, dimensions: [text] }, bindings: [text],
    catalog: { ...base.catalog, grain: [text] },
    source: { ...base.source, snapshot_id: text },
  });
  assert.equal(await invoke(equivalent(literal)), 'miss');
  assert.equal(await invoke(equivalent(sliced)), 'hit');
});

test('evict least recently used rows by bytes and skip oversized entries', async () => {
  // Freeze the array so V8 uses the same representation for the probe and every read.
  const rows = Object.freeze([answer]);
  const read = async () => rows;
  const probe = createAnalyticsRuntime(caching);
  await analyzeRuns(total, owner(probe, read));
  const bytes = probe.health().cache_bytes;
  assert.ok(bytes > 0);
  const tiny = createAnalyticsRuntime({ cache_bytes: bytes - 1 });
  await analyzeRuns(total, owner(tiny, read));
  assert.equal(tiny.health().cache_bytes, 0);
  const runtime = createAnalyticsRuntime({ cache_bytes: 2 * bytes });
  for (const [workspace_id, cache] of [['a', 'miss'], ['b', 'miss'], ['a', 'hit'], ['c', 'miss'],
    ['a', 'hit'], ['b', 'miss']]) {
    assert.equal((await analyzeRuns(total, owner(runtime, read, { workspace_id }))).cache, cache);
    assert.ok(runtime.health().cache_bytes <= 2 * bytes);
  }
  assert.equal(runtime.health().evictions, 2);
  runtime.clear();
  assert.equal(runtime.health().cache_bytes, 0);
  assert.equal(runtime.health().cache_entries, 0);
});

test('failed validation, partial reads and oversized responses never populate the cache', async () => {
  const runtime = createAnalyticsRuntime(caching);
  let reads = 0;
  const read = async () => [++reads === 2 ? { ...answer, runs: -1n } : answer];
  const guarded = owner(runtime, read, { run_partitions: 2 });
  await assert.rejects(analyzeRuns(total, guarded), { code: 'INVALID_RESULT' });
  assert.equal(runtime.health().cache_entries, 0);
  const tiny = owner(runtime, read, { budget: { ...request.budget, max_bytes: 8 } });
  await assert.rejects(analyzeRuns(total, tiny), { code: 'LIMIT_EXCEEDED' });
  assert.equal(runtime.health().cache_entries, 0);
  assert.equal((await analyzeRuns(total, guarded)).cache, 'miss');
  assert.equal((await analyzeRuns(total, guarded)).cache, 'hit');
  assert.equal(reads, 5);
  assert.equal(runtime.health().cache_entries, 2);
});

test('cancellation while copying a cache entry discards all staged reads', async () => {
  const runtime = createAnalyticsRuntime({ ...caching, max_queued: 1 });
  const controller = new AbortController();
  let reads = 0;
  const interrupt = { ...answer, get runs() { controller.abort(); return 10n; } };
  const read = async () => [++reads === 2 ? interrupt : answer];
  const guarded = owner(runtime, read, { run_partitions: 2 });
  await assert.rejects(analyzeRuns(total, { ...guarded, signal: controller.signal }), { code: 'CANCELLED' });
  const result = await analyzeRuns(total, guarded);
  assert.equal(result.cache, 'miss');
  assert.equal(reads, 4);
  assert.equal(runtime.health().hits, 0);
  assert.equal(runtime.health().cancelled, 1);
});

function barrier() {
  const start = Promise.withResolvers();
  const stop = Promise.withResolvers();
  return {
    started: start.promise, release: stop.resolve,
    async read(sql, bindings, signal) {
      start.resolve(signal);
      await stop.promise;
      return [answer];
    },
  };
}

test('admit in FIFO order, remove cancelled waiters and drain accepted work on close', async () => {
  const runtime = createAnalyticsRuntime({ ...caching, max_queued: 2 });
  const gate = barrier();
  const first = analyzeRuns(total, owner(runtime, gate.read));
  await gate.started;
  const admitted = [];
  function invoke(id, signal) {
    return analyzeRuns(total, runtime.host({
      signal,
      authorize() {
        admitted.push(id);
        return host(async () => [answer], { reuse }).authorize();
      },
    }));
  }
  const controller = new AbortController();
  const second = invoke(2);
  const cancelled = invoke(3, controller.signal);
  await assert.rejects(invoke(4), { code: 'OWNER_BUSY' });
  controller.abort();
  await assert.rejects(cancelled, { code: 'CANCELLED' });
  assert.equal(runtime.health().queued, 1);
  const last = invoke(5);
  const closed = runtime.close();
  assert.equal(closed, runtime.close());
  assert.equal(runtime.health().state, 'draining');
  await assert.rejects(invoke(6), { code: 'OWNER_BUSY' });
  assert.deepEqual(admitted, []);
  gate.release();
  const results = await Promise.all([first, second, last]);
  await closed;
  assert.deepEqual(results.map(r => r.cache), ['miss', 'hit', 'hit']);
  assert.deepEqual(admitted, [2, 5]);
  const health = runtime.health();
  assert.equal(health.state, 'closed');
  assert.equal(health.peak_active, 1);
  assert.equal(health.peak_queued, 2);
  assert.equal(health.refused, 2);
  assert.equal(health.cancelled, 1);
  assert.equal(health.completed, 3);
  assert.equal(health.cache_bytes, 0);
  assert.ok(health.queue_wait_ms > 0);
  await assert.rejects(invoke(7), { code: 'OWNER_BUSY' });
});

test('one shared signal cancels the active read and its queued peer even if propagation stops', async () => {
  const runtime = createAnalyticsRuntime({ ...caching, max_queued: 1 });
  const caller = new AbortController();
  const block = event => event.stopImmediatePropagation();
  caller.signal.addEventListener('abort', block);
  const gate = barrier();
  const first = analyzeRuns(total, { ...owner(runtime, gate.read), signal: caller.signal });
  const signal = await gate.started;
  let admitted = false;
  const second = analyzeRuns(total, runtime.host({
    signal: caller.signal,
    authorize() { admitted = true; return host(async () => [answer], { reuse }).authorize(); },
  }));
  assert.equal(runtime.health().queued, 1);
  caller.abort();
  gate.release();
  const results = await Promise.allSettled([first, second]);
  assert.deepEqual(results.map(r => r.reason?.code), ['CANCELLED', 'CANCELLED']);
  assert.equal(signal.aborted, true);
  assert.equal(admitted, false);
  assert.equal(runtime.health().cache_entries, 0);
  assert.deepEqual(getEventListeners(caller.signal, 'abort'), [block]);
  await runtime.close();
  assert.equal(runtime.health().cancelled, 2);
});

test('queue time counts against the original deadline and permissions are resolved at admission', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const runtime = createAnalyticsRuntime({ ...caching, max_queued: 2 });
  const gate = barrier();
  const first = analyzeRuns(total, owner(runtime, gate.read));
  await gate.started;
  let grants = 0;
  let allowed = true;
  const waiting = runtime.host({
    authorize() {
      grants++;
      return allowed ? host(async () => [answer], { reuse }).authorize() : null;
    },
  });
  const expired = { ...total, budget: { ...total.budget, timeout_ms: 10_000 } };
  const queued = analyzeRuns(expired, waiting);
  assert.equal(runtime.health().queued, 1);
  t.mock.timers.tick(expired.budget.timeout_ms);
  await assert.rejects(queued, { code: 'TIMEOUT' });
  assert.equal(runtime.health().timed_out, 1);
  assert.equal(runtime.health().queued, 0);
  const pending = analyzeRuns(total, waiting);
  assert.equal(grants, 0);
  allowed = false;
  gate.release();
  await first;
  await assert.rejects(pending, { code: 'ACCESS_DENIED' });
  assert.equal(grants, 1);
  assert.equal(runtime.health().hits, 0);
  assert.equal(runtime.health().cache_entries, 0);
});

test('hold the slot until an interrupted owner settles and never reuse its late result', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const code of ['CANCELLED', 'TIMEOUT']) {
    const runtime = createAnalyticsRuntime(caching);
    const gate = barrier();
    const controller = new AbortController();
    const caller = { ...owner(runtime, gate.read), signal: controller.signal };
    const pending = analyzeRuns(total, caller);
    const signal = await gate.started;
    assert.equal(signal.aborted, false);
    if (code === 'CANCELLED') controller.abort();
    else t.mock.timers.tick(total.budget.timeout_ms);
    await assert.rejects(pending, { code });
    assert.ok(signal.aborted);
    await assert.rejects(analyzeRuns(total, owner(runtime, gate.read)), { code: 'OWNER_BUSY' });
    const closed = runtime.close();
    assert.equal(runtime.health().active, 1);
    assert.equal(runtime.health().state, 'draining');
    gate.release();
    await closed;
    assert.equal(runtime.health().completed, 0);
    assert.equal(runtime.health().cache_entries, 0);
    assert.equal(runtime.health()[code === 'CANCELLED' ? 'cancelled' : 'timed_out'], 1);
  }
});

test('clearing or moving the revision forward prevents an older read repopulating the cache', async () => {
  for (const reason of ['clear', 'correction', 'revocation']) {
    const runtime = createAnalyticsRuntime({ ...caching, max_concurrent: 2 });
    const gate = barrier();
    const first = analyzeRuns(total, owner(runtime, gate.read));
    await gate.started;
    if (reason === 'clear') runtime.clear();
    if (reason === 'correction') {
      const corrected = { reuse: { ...reuse, data_revision: 'updated' } };
      await analyzeRuns(total, owner(runtime, async () => [{ ...answer, runs: 5n }], corrected));
    }
    if (reason === 'revocation') {
      await assert.rejects(analyzeRuns(total, runtime.host({ authorize: () => null })), { code: 'ACCESS_DENIED' });
    }
    gate.release();
    await first;
    const check = await analyzeRuns(total, owner(runtime, async () => [{ ...answer, runs: 3n }]));
    assert.equal(check.cache, 'miss');
    assert.equal(check.rows[0].run_count, '3');
  }
});

test('a clear during authorization fences the pending grant and the next request recomputes', async () => {
  const runtime = createAnalyticsRuntime(caching);
  const pending = Promise.withResolvers();
  const first = analyzeRuns(total, runtime.host({ authorize: () => pending.promise }));
  runtime.clear();
  pending.resolve(host(async () => [answer], { reuse }).authorize());
  await first;
  assert.equal(runtime.health().cache_entries, 0);
  assert.equal((await analyzeRuns(total, owner(runtime, async () => [answer]))).cache, 'miss');
});

test('an earlier authorization resolving late cannot replace the corrected version', async () => {
  const runtime = createAnalyticsRuntime({ ...caching, max_concurrent: 2 });
  const pending = Promise.withResolvers();
  const first = analyzeRuns(total, runtime.host({ authorize: () => pending.promise }));
  const current = owner(runtime, async () => [{ ...answer, runs: 6n }], {
    reuse: { ...reuse, principal_id: sliced, data_revision: 'corrected' },
  });
  assert.equal((await analyzeRuns(total, current)).cache, 'miss');
  pending.resolve(host(async () => [answer], { reuse: { ...reuse, principal_id: literal } }).authorize());
  assert.equal((await first).cache, 'disabled');
  assert.equal(runtime.health().cache_entries, 1);
  const after = await analyzeRuns(total, current);
  assert.equal(after.cache, 'hit');
  assert.equal(after.rows[0].run_count, '6');
});

test('a late grant cannot repopulate an older version after its successor leaves the cache', async () => {
  const rows = Object.freeze([answer]);
  const read = async () => rows;
  const probe = createAnalyticsRuntime(caching);
  await analyzeRuns(total, owner(probe, read));
  const bytes = probe.health().cache_bytes;
  await probe.close();
  for (const oversized of [false, true]) {
    const runtime = createAnalyticsRuntime({ cache_bytes: bytes, max_concurrent: 2 });
    const pending = Promise.withResolvers();
    const first = analyzeRuns(total, runtime.host({ authorize: () => pending.promise }));
    const newer = oversized ? async () => [{ ...answer, padding: 'x'.repeat(bytes) }] : read;
    const current = owner(runtime, newer, { reuse: { ...reuse, data_revision: '9' } });
    await analyzeRuns(total, current);
    assert.equal(runtime.health().cache_entries, oversized ? 0 : 1);
    const other = owner(runtime, read, { workspace_id: 'other' });
    await analyzeRuns(total, other);
    const evictions = runtime.health().evictions;
    pending.resolve(host(read, { reuse }).authorize());
    assert.equal((await first).cache, 'disabled');
    assert.equal(runtime.health().evictions, evictions);
    assert.equal((await analyzeRuns(total, other)).cache, 'hit');
    // An explicit fresh grant can use the same historical snapshot again.
    assert.equal((await analyzeRuns(total, owner(runtime, read))).cache, 'miss');
    assert.equal((await analyzeRuns(total, owner(runtime, read))).cache, 'hit');
    await runtime.close();
  }
});
