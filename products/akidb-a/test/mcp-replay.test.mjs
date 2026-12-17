// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { AnalysisError } from '../src/contract.mjs';
import { createMcpAnalysisSessions } from '../src/mcp-sessions.mjs';

const lookup = session_id => ({ session_id });
const evidenceRecord = Object.freeze({ evidence_id: 'evidence-1', operator: 'catalog_aggregate' });
const evidenceLookup = session_id => ({ ...lookup(session_id), evidence_id: evidenceRecord.evidence_id });

function completed(id, { status = 'completed', size = 0 } = {}) {
  const state = { session_id: id, status, budget_usage: { queries: 1 }, result: { evidence: [evidenceRecord] } };
  if (size) state.result.large = 'x'.repeat(size);
  return { id, result: Promise.resolve(state), getStatus: () => state, cancel() {} };
}

function pending(id) {
  const terminal = Promise.withResolvers();
  let state = { session_id: id, status: 'running', budget_usage: { queries: 1 } };
  return {
    id, result: terminal.promise, getStatus: () => state,
    cancel() {
      state = { ...state, status: 'cancelled', error: 'CANCELLED' };
      terminal.resolve(state);
    },
  };
}

async function retain(registry, id, options = {}) {
  const { signal } = new AbortController();
  await registry.start({ id, ...options }, signal);
  registry.finishStart(signal, true);
  return registry.result(lookup(id));
}

test('replay retains a new session only after delivering the new handoff', async t => {
  const calls = [];
  const callbacks = async (session, signal) => {
    calls.push({ session, signal });
    return completed('replay-' + session.session_id);
  };
  const registry = createMcpAnalysisSessions(async ({ id, ...options }) => completed(id, options), 4096, callbacks);
  t.after(() => registry.close());
  for (const status of ['completed', 'partial']) {
    const source = await retain(registry, status, { status });
    const transport = new AbortController();
    const handoff = await registry.replay(lookup(status), transport.signal);
    assert.deepEqual(handoff, { session_id: 'replay-' + status, status: 'completed', budget_usage: { queries: 1 } });
    assert.equal(calls.at(-1).session, source);
    assert.throws(() => registry.result(lookup(handoff.session_id)), { code: 'UNKNOWN_SESSION' });
    await assert.rejects(registry.replay(lookup(handoff.session_id), new AbortController().signal), { code: 'REPLAY_UNAVAILABLE' });
    registry.finishStart(transport.signal, true);
    transport.abort();
    assert.equal(calls.at(-1).signal.aborted, false);
    assert.equal(registry.result(lookup(handoff.session_id)).status, 'completed');
    assert.equal(registry.result(lookup(status)), source);
  }
});

test('replay rejects malformed requests and distinguishes unavailable sessions from busy owners', async t => {
  const ready = async ({ id, ...options }) => id === 'running' ? pending(id) : completed(id, options);
  const noReplay = createMcpAnalysisSessions(ready, 4096);
  const registry = createMcpAnalysisSessions(ready, 4096, async () => assert.fail('unavailable replay called'));
  t.after(() => { noReplay.close(); registry.close(); });
  await retain(noReplay, 'known');
  await retain(registry, 'known');
  await retain(registry, 'failed', { status: 'failed' });
  await retain(registry, 'cancelled', { status: 'cancelled' });
  await retain(registry, 'running');
  await assert.rejects(noReplay.replay(lookup('known')), { code: 'REPLAY_UNAVAILABLE' });
  for (const bad of [{}, { session_id: 5 }, { session_id: 'bad\0id' }, { session_id: 'known', source: 'caller' }]) {
    await assert.rejects(registry.replay(bad), { code: 'INVALID_REQUEST' });
  }
  for (const id of ['unknown', 'running', 'cancelled', 'failed']) {
    await assert.rejects(registry.replay(lookup(id)), { code: 'REPLAY_UNAVAILABLE' });
  }
  await assert.rejects(registry.replay(lookup('known')), { code: 'OWNER_BUSY' });
});

test('replay honors revocation, a rejected handoff, and oversized terminal results', async t => {
  const entered = Promise.withResolvers();
  const approved = Promise.withResolvers();
  const steps = [
    async () => { entered.resolve(); return approved.promise; },
    async () => pending('undelivered'),
    async () => pending('detached'),
    async () => completed('oversized', { size: 2048 }),
  ];
  const registry = createMcpAnalysisSessions(async ({ id }) => completed(id), 512, (...args) => steps.shift()(...args));
  t.after(() => registry.close());
  const source = await retain(registry, 'source');
  const { signal } = new AbortController();
  const awaitingGrant = registry.replay(lookup('source'), signal);
  await entered.promise;
  await assert.rejects(registry.start(lookup('other'), new AbortController().signal), { code: 'OWNER_BUSY' });
  await assert.rejects(registry.replay(lookup('source'), new AbortController().signal), { code: 'OWNER_BUSY' });
  approved.reject(new AnalysisError('ACCESS_DENIED'));
  await assert.rejects(awaitingGrant, { code: 'ACCESS_DENIED' });
  assert.equal(registry.result(lookup('source')), source);

  const next = new AbortController();
  assert.equal((await registry.replay(lookup('source'), next.signal)).status, 'running');
  registry.finishStart(next.signal, false);
  assert.throws(() => registry.result(lookup('undelivered')), { code: 'UNKNOWN_SESSION' });

  const detached = new AbortController();
  assert.equal((await registry.replay(lookup('source'), detached.signal)).status, 'running');
  registry.finishStart(detached.signal, true);
  detached.abort();
  assert.equal(registry.status(lookup('detached')).status, 'running');
  assert.equal(registry.cancel(lookup('detached')).status, 'cancelled');
  await assert.rejects(registry.replay(lookup('detached')), { code: 'REPLAY_UNAVAILABLE' });

  const final = new AbortController();
  assert.equal((await registry.replay(lookup('source'), final.signal)).error, 'LIMIT_EXCEEDED');
  registry.finishStart(final.signal, true);
  assert.deepEqual(registry.result(lookup('oversized')), {
    session_id: 'oversized', status: 'failed', budget_usage: { queries: 1 }, error: 'LIMIT_EXCEEDED',
  });
  await assert.rejects(registry.replay(lookup('oversized')), { code: 'REPLAY_UNAVAILABLE' });
});

test('cancelling an opening or closing the registry discards a late replay handle', async () => {
  for (const stop of ['transport', 'close']) {
    const callback = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const controller = new AbortController();
    const registry = createMcpAnalysisSessions(async ({ id }) => completed(id), 4096, (_source, signal) => {
      entered.resolve(signal);
      return callback.promise;
    });
    try {
      await retain(registry, 'source');
      const replay = registry.replay(lookup('source'), controller.signal);
      const signal = await entered.promise;
      if (stop === 'transport') controller.abort();
      else registry.close();
      assert.equal(signal.aborted, true);
      const state = pending('late');
      const lateResult = Promise.withResolvers();
      const late = { ...state, result: lateResult.promise, cancel() {
        state.cancel();
        lateResult.reject(new AnalysisError('CANCELLED'));
      } };
      callback.resolve(late);
      await assert.rejects(replay, { code: 'CANCELLED' });
      registry.finishStart(controller.signal, true);
      assert.equal(late.getStatus().status, 'cancelled');
      assert.throws(() => registry.result(lookup('late')), { code: 'UNKNOWN_SESSION' });
    } finally {
      registry.close();
    }
  }
});

test('a duplicate replay id cannot replace a retained result', async t => {
  const duplicate = pending('source');
  const registry = createMcpAnalysisSessions(async ({ id }) => completed(id), 4096, async () => duplicate);
  t.after(() => registry.close());
  const source = await retain(registry, 'source');
  const { signal } = new AbortController();
  await assert.rejects(registry.replay(lookup('source'), signal), { code: 'INVALID_RESULT' });
  registry.finishStart(signal, true);
  assert.equal(duplicate.getStatus().status, 'cancelled');
  assert.equal(registry.result(lookup('source')), source);
});

test('an expired or evicted source cannot start or finish a replay', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const authorization = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const registry = createMcpAnalysisSessions(async ({ id }) => completed(id), 4096, (_source, signal) => {
    entered.resolve(signal);
    return authorization.promise;
  });
  t.after(() => registry.close());
  for (let slot = 0; slot < 17; slot++) await retain(registry, String(slot));
  await assert.rejects(registry.replay(lookup('0')), { code: 'REPLAY_UNAVAILABLE' });
  const { signal } = new AbortController();
  const opening = registry.replay(lookup('16'), signal);
  await entered.promise;
  t.mock.timers.tick(300_001);
  const late = pending('expired-replay');
  authorization.resolve(late);
  await assert.rejects(opening, { code: 'REPLAY_UNAVAILABLE' });
  registry.finishStart(signal, true);
  assert.equal(late.getStatus().status, 'cancelled');
  assert.throws(() => registry.result(lookup('expired-replay')), { code: 'UNKNOWN_SESSION' });
  await assert.rejects(registry.replay(lookup('16')), { code: 'REPLAY_UNAVAILABLE' });
});

test('evidence reauthorizes the published record and propagates revocation', async t => {
  let seen;
  let mode = 'allow';
  const open = async ({ id }) => completed(id);
  const registry = createMcpAnalysisSessions(open, 4096, undefined, async (session, id, signal) => {
    seen = { session, id, signal };
    if (mode === 'deny') throw new AnalysisError('ACCESS_DENIED');
    if (mode === 'foreign') return { ...evidenceRecord, operator: 'other' };
    return evidenceRecord;
  });
  const legacy = createMcpAnalysisSessions(open, 4096);
  t.after(() => { registry.close(); legacy.close(); });
  const source = await retain(registry, 'source');
  await retain(legacy, 'source');
  assert.deepEqual(legacy.evidence(evidenceLookup('source')), { session_id: 'source', evidence: evidenceRecord });
  assert.throws(() => registry.evidence({ session_id: 'source' }), { code: 'INVALID_REQUEST' });
  assert.throws(() => registry.evidence({ session_id: 'source', evidence_id: 'unknown' }), { code: 'UNKNOWN_EVIDENCE' });
  assert.equal(seen, undefined);
  assert.deepEqual(await registry.evidence(evidenceLookup('source')), { session_id: 'source', evidence: evidenceRecord });
  assert.equal(seen.session, source);
  assert.equal(seen.id, evidenceRecord.evidence_id);
  assert.equal(seen.signal.aborted, false);
  mode = 'deny';
  await assert.rejects(registry.evidence(evidenceLookup('source')), { code: 'ACCESS_DENIED' });
  mode = 'foreign';
  await assert.rejects(registry.evidence(evidenceLookup('source')), { code: 'INVALID_RESULT' });
});

test('cancelled, closed, evicted, or expired evidence lookups cannot publish late metadata', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const stop of ['transport', 'close', 'eviction', 'expiry']) {
    const entered = Promise.withResolvers();
    const grant = Promise.withResolvers();
    const controller = new AbortController();
    const registry = createMcpAnalysisSessions(async ({ id }) => completed(id), 4096, undefined, (_session, _id, signal) => {
      entered.resolve(signal);
      return grant.promise;
    });
    try {
      await retain(registry, 'source');
      const evidence = registry.evidence(evidenceLookup('source'), controller.signal);
      const signal = await entered.promise;
      const code = stop === 'transport' || stop === 'close' ? 'CANCELLED' : 'UNKNOWN_SESSION';
      const rejected = assert.rejects(evidence, { code });
      if (stop === 'transport') controller.abort();
      else if (stop === 'close') registry.close();
      else if (stop === 'expiry') t.mock.timers.tick(300_001);
      else for (let slot = 0; slot < 16; slot++) await retain(registry, String(slot));
      assert.equal(signal.aborted, true);
      await rejected;
    } finally {
      grant.resolve(evidenceRecord);
      registry.close();
    }
  }
});
