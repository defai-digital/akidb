// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { registerDataset } from 'akidb-a';
import { createChartShadow } from '../examples/chart-shadow.mjs';

const model = registerDataset({
  dataset: 'shadow_totals', version: 1, grain: ['workspace_id', 'id'],
  columns: { workspace_id: { type: 'VARCHAR', nullable: false }, id: { type: 'BIGINT', nullable: false },
    region: { type: 'VARCHAR', nullable: false } },
  dimensions: { region: { column: 'region', version: 1 } },
  metrics: { orders: { version: 1, aggregation: 'count', unit: 'orders' } },
});
const scope = { workspace_id: 'private-workspace', snapshot: { id: 'private-revision', complete: true,
  observed_at: '2030-01-01T00:00:00Z' }, constraints: [{ column: 'region', op: 'eq', value: 'private-key' }] };
const budget = { max_rows: 12, timeout_ms: 2500 };
const query = { columns: [], metrics: ['orders'] };
const answer = [{ orders: 9007199254740999n }];
const raw = (amount = '9007199254740999') => [{ output_rows: 1n, valid_source: true, valid_grain: true,
  valid_relationships: true, level_id: 0n, m0_0: amount }];

function prepare({ read, authorize, candidateScope = scope, timeout_ms = budget.timeout_ms, rate = 100 } = {}) {
  let reads = 0;
  let authorizations = 0;
  let baselines = 0;
  const grant = { dataset: model, dimensions: ['region'], metrics: ['orders'], ...candidateScope,
    budget: { ...budget, max_bytes: 65_536 }, read(...args) { reads++; return read ? read(...args) : raw(); } };
  const shadow = createChartShadow({ model, budget: { ...budget, timeout_ms }, sample_rate_bps: rate,
    candidateHost: { authorize(...args) { authorizations++; return authorize ? authorize(...args) : grant; } } });
  return { shadow, counts: () => [baselines, authorizations, reads],
    run(options) { return shadow.run({ query, sample_bucket: 0, scope, baseline_schema: [{ name: 'orders', type: 'BIGINT' }],
      readBaseline() { baselines++; return answer; }, ...options }); } };
}

test('sample deterministically, default off and decline unsupported charts or row formats', async () => {
  const { shadow, run, counts } = prepare();
  assert.equal(await run(), answer);
  shadow.setEnabled(true);
  assert.equal(await run({ sample_bucket: 100 }), answer);
  assert.equal(await run({ sample_bucket: -1 }), answer);
  assert.equal(await run({ query: { ...query, raw_sql: 'private SQL' } }), answer);
  const unsupported = [{ orders: 1.25 }];
  assert.equal(await run({ readBaseline: () => unsupported }), unsupported);
  assert.equal(await run({ sample_bucket: 99 }), answer);
  await shadow.drain();
  assert.deepEqual(counts(), [5, 1, 1]);
  const status = shadow.status();
  assert.equal(status.matched, 1);
  assert.equal(status.skipped, 5);
  assert.equal(status.skip_reasons.disabled, 1);
  assert.equal(status.skip_reasons.unsampled, 2);
  assert.equal(status.skip_reasons.unsupported, 1);
  assert.equal(status.skip_reasons.unsupported_rows, 1);
  assert.doesNotMatch(JSON.stringify(status), /private|9007199254740999|raw_sql/);
});

test('capture exact baseline rows, count a mismatch, and never route the candidate to the caller', async () => {
  let calls = 0;
  const { shadow, run, counts } = prepare({ read: () => raw(++calls === 1 ? '9007199254740999' : '9007199254740998') });
  shadow.setEnabled(true);
  const displayed = structuredClone(answer);
  assert.equal(await run({ readBaseline: () => displayed }), displayed);
  displayed[0].orders = 0n;
  await shadow.drain();
  assert.equal(shadow.status().matched, 1);
  assert.equal(await run(), answer);
  await shadow.drain();
  assert.deepEqual(counts(), [1, 2, 2]);
  assert.equal(shadow.status().mismatched, 1);
});

test('simultaneous unfiltered baselines admit one candidate with no constraints', async () => {
  const { constraints, ...unrestricted } = scope;
  const { shadow, run, counts } = prepare({ candidateScope: unrestricted });
  const response = Promise.withResolvers();
  shadow.setEnabled(true);
  const calls = Array.from({ length: 8 }, () => run({ scope: unrestricted, readBaseline: () => response.promise }));
  response.resolve(answer);
  for (const displayed of await Promise.all(calls)) assert.equal(displayed, answer);
  await shadow.drain();
  assert.deepEqual(counts(), [0, 1, 1]);
  assert.equal(shadow.status().matched, 1);
  assert.equal(shadow.status().skip_reasons.busy, 7);
});

test('leave baseline failures untouched and refuse candidate denial or mismatched scope before SQL', async () => {
  const denied = prepare({ authorize: () => null });
  denied.shadow.setEnabled(true);
  const error = new Error('sensitive baseline failure');
  await assert.rejects(denied.run({ readBaseline() { throw error; } }), value => value === error);
  assert.deepEqual(denied.counts(), [0, 0, 0]);
  assert.equal(denied.shadow.status().baseline_errors, 1);
  assert.equal(await denied.run(), answer);
  await denied.shadow.drain();
  assert.deepEqual(denied.counts(), [1, 1, 0]);
  assert.equal(denied.shadow.status().skip_reasons.denied, 1);
  for (const candidateScope of [
    { ...scope, snapshot: { ...scope.snapshot, id: 'other-version' } },
    { ...scope, workspace_id: 'other-workspace' },
    { ...scope, constraints: [{ column: 'region', op: 'eq', value: 'other-policy' }] },
  ]) {
    const wrong = prepare({ candidateScope });
    wrong.shadow.setEnabled(true);
    assert.equal(await wrong.run(), answer);
    await wrong.shadow.drain();
    assert.deepEqual(wrong.counts(), [1, 1, 0]);
    assert.equal(wrong.shadow.status().skip_reasons.scope_changed, 1);
  }
});

test('dispatch the reader captured at authorization when the host later replaces it', async () => {
  let originalReads = 0;
  let replacementReads = 0;
  const grant = Object.assign(Object.create({
    read() {
      assert.equal(this, grant);
      originalReads++;
      return raw();
    },
  }), {
    dataset: model, dimensions: ['region'], metrics: ['orders'], ...scope,
    budget: { ...budget, max_bytes: 65_536 },
  });
  const { shadow, run } = prepare({ authorize() {
    // Run after the wrapper has copied the grant and before the catalog reads.
    queueMicrotask(() => queueMicrotask(() => {
      grant.read = () => { replacementReads++; return raw('2'); };
    }));
    return grant;
  } });
  shadow.setEnabled(true);
  assert.equal(await run(), answer);
  await shadow.drain();
  assert.deepEqual([originalReads, replacementReads], [1, 0]);
  assert.equal(shadow.status().matched, 1);
});

test('kill immediately, keep the owner slot until interrupted work drains, and leave new baselines live', async () => {
  const entered = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const nativeDrain = Promise.withResolvers();
  const { shadow, run, counts } = prepare({ read(_sql, _bindings, signal) {
    signal.addEventListener('abort', () => stopped.resolve(), { once: true });
    entered.resolve(signal);
    return nativeDrain.promise;
  } });
  shadow.setEnabled(true);
  assert.equal(await run(), answer);
  const signal = await entered.promise;
  assert.equal(shadow.status().active, true);
  shadow.setEnabled(false);
  await stopped.promise;
  assert.equal(signal.aborted, true);
  assert.equal(await run(), answer);
  shadow.setEnabled(true);
  assert.equal(await run(), answer);
  assert.deepEqual(counts(), [3, 1, 1]);
  nativeDrain.resolve(raw());
  await shadow.drain();
  assert.equal(shadow.status().active, false);
  assert.equal(shadow.status().matched, 0);
  assert.equal(shadow.status().skip_reasons.cancelled, 1);
  assert.equal(shadow.status().skip_reasons.disabled, 1);
  assert.equal(shadow.status().skip_reasons.busy, 1);
});

test('drain waits for cancelled authorization to finish before reusing the shadow owner', async () => {
  const entered = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const authorization = Promise.withResolvers();
  const { shadow, run, counts } = prepare({ authorize(_plan, signal) {
    signal.addEventListener('abort', () => stopped.resolve(), { once: true });
    entered.resolve();
    return authorization.promise;
  } });
  shadow.setEnabled(true);
  try {
    assert.equal(await run(), answer);
    await entered.promise;
    shadow.setEnabled(false);
    await stopped.promise;
    let drained = false;
    const draining = shadow.drain().then(() => { drained = true; });
    await setImmediate();
    assert.equal(drained, false);
    assert.equal(shadow.status().active, true);

    shadow.setEnabled(true);
    assert.equal(await run(), answer);
    assert.deepEqual(counts(), [2, 1, 0]);
    assert.equal(shadow.status().skip_reasons.busy, 1);

    let lateReads = 0;
    authorization.resolve({
      dataset: model, dimensions: ['region'], metrics: ['orders'], ...scope,
      budget: { ...budget, max_bytes: 65_536 }, read() { lateReads++; return raw(); },
    });
    await draining;
    assert.equal(lateReads, 0);
    assert.equal(shadow.status().active, false);
    assert.equal(shadow.status().skip_reasons.cancelled, 1);
  } finally {
    authorization.resolve(null);
    await shadow.drain();
  }
});

test('re-enabling after a kill cannot publish a candidate for an earlier live read', async () => {
  const { shadow, run, counts } = prepare();
  const heldBaseline = Promise.withResolvers();
  shadow.setEnabled(true);
  const started = run({ readBaseline: () => heldBaseline.promise });
  shadow.setEnabled(false);
  shadow.setEnabled(true);
  heldBaseline.resolve(answer);
  assert.equal(await started, answer);
  await shadow.drain();
  assert.deepEqual(counts(), [0, 0, 0]);
  assert.equal(shadow.status().skip_reasons.disabled, 1);
});

test('drain fences a pending baseline and skips accessors or alternate row iterators', async () => {
  const { shadow, run, counts } = prepare();
  shadow.setEnabled(true);
  const held = Promise.withResolvers();
  const pending = run({ readBaseline: () => held.promise });
  await shadow.drain();
  held.resolve(answer);
  assert.equal(await pending, answer);
  let calls = 0;
  const accessor = [];
  Object.defineProperty(accessor, 0, { get() { calls++; return answer[0]; } });
  const iterable = [{ orders: 2n }];
  iterable[Symbol.iterator] = function* () { calls++; yield answer[0]; };
  for (const displayed of [accessor, iterable]) {
    assert.equal(await run({ readBaseline: () => displayed }), displayed);
    await shadow.drain();
  }
  assert.equal(calls, 0);
  assert.equal(shadow.status().skip_reasons.unsupported_rows, 2);
  assert.deepEqual(counts(), [0, 0, 0]);
});

test('require matching ordered types even for an empty baseline', async () => {
  const { shadow, run } = prepare({ read: () => [{ ...raw()[0], output_rows: 0n }] });
  shadow.setEnabled(true);
  const grouped = { ...query, columns: ['region'] };
  const empty = [];
  const baseline_schema = [{ name: 'region', type: 'VARCHAR' }, { name: 'orders', type: 'VARCHAR' }];
  assert.equal(await run({ query: grouped, baseline_schema, readBaseline: () => empty }), empty);
  await shadow.drain();
  assert.equal(shadow.status().mismatched, 1);
  assert.equal(shadow.status().empty_matches, 0);
  assert.equal(await run({ query: grouped, baseline_schema: [], readBaseline: () => empty }), empty);
  assert.equal(shadow.status().skip_reasons.unsupported, 1);
});

test('honor request cancellation, deadline and owner errors without touching the baseline', async () => {
  const caller = new AbortController();
  const cancelled = prepare();
  cancelled.shadow.setEnabled(true);
  assert.equal(await cancelled.run({ signal: caller.signal, readBaseline(signal) {
    assert.equal(signal, caller.signal);
    caller.abort();
    return answer;
  } }), answer);
  await cancelled.shadow.drain();
  assert.deepEqual(cancelled.counts(), [0, 0, 0]);
  assert.equal(cancelled.shadow.status().skip_reasons.cancelled, 1);

  const timed = prepare({ timeout_ms: 50, read(_sql, _bindings, signal) {
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted private owner')), { once: true }));
  } });
  timed.shadow.setEnabled(true);
  assert.equal(await timed.run(), answer);
  await timed.shadow.drain();
  assert.equal(timed.shadow.status().skip_reasons.deadline, 1);
  assert.equal(timed.counts()[0], 1);

  const failed = prepare({ read() { throw new Error('sensitive native SQL and bindings'); } });
  failed.shadow.setEnabled(true);
  assert.equal(await failed.run(), answer);
  await failed.shadow.drain();
  assert.deepEqual(failed.counts(), [1, 1, 1]);
  assert.equal(failed.shadow.status().skip_reasons.owner_error, 1);
  assert.doesNotMatch(JSON.stringify(failed.shadow.status()), /sensitive|SQL|bindings/);
});
