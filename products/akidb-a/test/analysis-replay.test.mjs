// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnalyticsRuntime, getAnalysisEvidence, replayAnalysis, startAnalysis } from 'akidb-a';
import { validateAnalysisSession } from '../src/analysis-contracts.mjs';
import { resultFingerprint } from '../src/analysis-fingerprint.mjs';
import { common, model, policy } from './support/catalog.mjs';

const goal = {
  goal: 'diagnose_change', dataset: model.dataset, metric: 'sales', allowed_dimensions: ['region'],
  period: common.period, baseline_period: { start: '2026-10-01', end_exclusive: common.period.start },
};
const grant = {
  ...policy, dataset: model,
  snapshot: { ...policy.snapshot, coverage: { start: goal.baseline_period.start, end_exclusive: goal.period.end_exclusive } },
  reuse: { principal_id: 'example-reader', policy_version: 'policy1', source_version: 'source1', data_revision: 'v1' },
};
const owner = {
  retain_for_replay: true,
  authorize(plan) {
    const after = plan.period.start === goal.period.start;
    return { ...grant, read: async () => [{
      valid_source: true, valid_grain: true, valid_relationships: true, output_rows: 1n, level_id: 0n,
      m0_0: after ? '4.20' : '2.10', ...(plan.group_by.length && { d0: 'east' }),
    }] };
  },
};
async function publish(host = owner, input = goal) {
  const session = await (await startAnalysis(model, input, host)).result;
  assert.equal(session.status, 'completed', session.error);
  return session;
}

test('the graph binds direct totals and related groups to typed plans and exact query positions', async () => {
  const session = await publish();
  const { manifest, claim_graph } = session.result;
  assert.equal(manifest.planner_version, 9);
  assert.deepEqual(manifest.source.coverage, { ...grant.snapshot.coverage, timezone: 'UTC' });
  assert.deepEqual(manifest.semantics.grain, { scope: 'workspace', key_count: 1 });
  assert.deepEqual(manifest.semantics.dimensions, [
    { dimension: 'region', version: 2, nullable: true, join: { version: 2, cardinality: 'many_to_one' } },
  ]);
  assert.equal(manifest.semantics.unit, 'USD');
  assert.deepEqual(claim_graph, [
    { claim_id: 'c1', path: '/claims/0', operator: 'additive_difference', evidence_indices: [0, 1] },
    { claim_id: 'c2', path: '/claims/1', operator: 'additive_difference', evidence_indices: [0, 1, 2, 3] },
  ]);
  assert.ok(Object.isFrozen(claim_graph[0].evidence_indices));
  assert.doesNotMatch(JSON.stringify(session), /example-reader|policy1|workspace_id|"visible"|order_id|accounts/);
  const { request, schema_version, ...record } = session;
  assert.deepEqual(validateAnalysisSession(structuredClone(record), request), session);
  for (const mutate of [
    result => { result.manifest.source.coverage = null; },
    result => { result.manifest.semantics.dimensions[0].join.version++; },
    result => { result.manifest.plan_fingerprint = 'a'.repeat(64); },
    result => { result.manifest.replay_of = session.session_id; },
    result => { result.manifest.replay_of = 'prior'; result.manifest.replay_unavailable = 'Expired'; },
    result => { result.claim_graph[1].evidence_indices.reverse(); },
    result => { result.claim_graph[0].path = '/claims/1'; },
    result => { result.claim_graph[0].operator = 'catalog_aggregate'; },
    result => { result.claim_graph.pop(); },
  ]) {
    const copy = structuredClone(record);
    mutate(copy.result);
    // Invalid edges or semantics must still fail after recomputing the digest.
    copy.result.manifest.result_fingerprint = resultFingerprint(request, copy.result);
    assert.throws(() => validateAnalysisSession(copy, request), { code: 'INVALID_RESULT' });
  }
  const changed = structuredClone(record);
  changed.result.warnings.push('UNEXPECTED');
  assert.throws(() => validateAnalysisSession(changed, request), { code: 'INVALID_RESULT' });
});

test('only published SDK receipts support lookup and the host alone opts in to replay', async () => {
  const session = await publish();
  const id = session.result.evidence[0].evidence_id;
  for (const copy of [undefined, structuredClone(session), { ...session }]) {
    await assert.rejects(getAnalysisEvidence(model, copy, id, owner), { code: 'UNKNOWN_EVIDENCE' });
  }
  await assert.rejects(getAnalysisEvidence(model, session, undefined, owner), { code: 'UNKNOWN_EVIDENCE' });
  await assert.rejects(replayAnalysis(model, session, { authorize: owner.authorize }), { code: 'REPLAY_UNAVAILABLE' });
  await assert.rejects(startAnalysis(model, { ...goal, retain_for_replay: true }, owner), { code: 'INVALID_REQUEST' });
  await assert.rejects(startAnalysis(model, goal, { ...owner, retain_for_replay: 'true' }), { code: 'ACCESS_DENIED' });
  const incomplete = await publish({ ...owner, authorize: plan => ({ ...owner.authorize(plan),
    reuse: { ...grant.reuse, principal_id: ' ' } }) });
  assert.match(incomplete.result.manifest.replay_unavailable, /reuse/);
  await assert.rejects(replayAnalysis(model, incomplete, owner), { code: 'REPLAY_UNAVAILABLE' });
});

test('abort or time out when the second preflight authorization never settles', { timeout: 5000 }, async () => {
  const limits = { timeout_ms: 400 };
  const session = await publish({ ...owner, analysis_budget: limits });
  for (const replay of [true, false]) {
    for (const cancel of [true, false]) {
      const controller = new AbortController();
      let permits = 0;
      const host = { ...owner, signal: controller.signal, analysis_budget: limits,
        authorize() {
          if (++permits === 1) return { ...grant, read: () => assert.fail('unexpected SQL') };
          if (cancel) controller.abort();
          return new Promise(() => {});
        } };
      const pending = replay ? replayAnalysis(model, session, host) :
        getAnalysisEvidence(model, session, session.result.evidence[0].evidence_id, host);
      await assert.rejects(pending, { code: cancel ? 'CANCELLED' : 'TIMEOUT' });
      assert.equal(permits, 2);
    }
  }
});

test('a step-specific change after successful preflight stops replay before any owner read', async () => {
  const session = await publish();
  let permits = 0;
  let reads = 0;
  const host = { ...owner, authorize() {
    const changed = ++permits > session.result.evidence.length + 1;
    return { ...grant, metrics: changed ? ['sales'] : grant.metrics, read: () => { reads++; } };
  } };
  const replay = await (await replayAnalysis(model, session, host)).result;
  assert.deepEqual([replay.status, replay.error, replay.result, reads], ['failed', 'ACCESS_DENIED', undefined, 0]);
});

test('a cancelled replay releases runtime admission even if its pending permit never arrives', { timeout: 3000 }, async () => {
  const session = await publish();
  const runtime = createAnalyticsRuntime({ max_concurrent: 1 });
  const pending = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let permits = 0;
  let reads = 0;
  const host = runtime.host({ ...owner, authorize(plan, signal) {
    if (++permits <= session.result.evidence.length + 1) return owner.authorize(plan);
    entered.resolve(signal);
    return pending.promise;
  } });
  const handle = await replayAnalysis(model, session, host);
  const signal = await entered.promise;
  handle.cancel();
  const cancelled = await handle.result;
  try {
    assert.equal(cancelled.status, 'cancelled');
    assert.ok(signal.aborted);
    assert.equal(runtime.health().active, 0);
    assert.equal((await publish(runtime.host(owner))).status, 'completed');
  } finally {
    pending.resolve({ ...grant, read: () => { reads++; } });
    await runtime.close();
  }
  assert.equal(reads, 0);
});

test('missing or malformed new retention scope stops before SQL, including on a later preflight step', async () => {
  const original = await publish();
  for (const invalid of [undefined, { ...grant.reuse, extra: 'undeclared' }]) {
    for (const at of [1, 3]) {
      let reads = 0;
      let calls = 0;
      const host = { ...owner, authorize: () => ({ ...grant, read() { reads++; },
        reuse: ++calls === at ? invalid : grant.reuse }) };
      await assert.rejects(replayAnalysis(model, original, host), { code: 'REPLAY_UNAVAILABLE' });
      assert.equal(calls, at);
      assert.equal(reads, 0);
    }
  }
});

test('an owner with its own cache can distinguish fresh replay and metadata-only authorization', async () => {
  const purposes = [];
  const host = { ...owner, authorize(plan, signal, operation, context) {
    purposes.push(context?.purpose);
    const current = owner.authorize(plan);
    if (context?.purpose === 'replay' && plan.period.start === goal.period.start) {
      const read = current.read;
      current.read = async () => (await read()).map(row => ({ ...row, m0_0: '5.20' }));
    }
    return current;
  } };
  const original = await publish(host);
  assert.ok(purposes.every(value => value === undefined));
  purposes.length = 0;
  await getAnalysisEvidence(model, original, original.result.evidence[0].evidence_id, host);
  assert.deepEqual(purposes, ['evidence', 'evidence']);
  purposes.length = 0;
  const replay = await (await replayAnalysis(model, original, host)).result;
  assert.equal(replay.error, 'INVALID_RESULT');
  assert.ok(purposes.length > original.result.evidence.length && purposes.every(value => value === 'replay'));
});

test('new replay identities form a chain without retaining mutable input goals', async () => {
  const input = structuredClone(goal);
  const original = await publish(owner, input);
  input.metric = 'orders';
  input.allowed_dimensions.length = 0;
  const replay = await (await replayAnalysis(model, original, owner)).result;
  const repeat = await (await replayAnalysis(model, replay, owner)).result;
  assert.equal(repeat.result.manifest.replay_of, replay.session_id);
  assert.equal(replay.result.manifest.replay_of, original.session_id);
  assert.equal(repeat.result.manifest.result_fingerprint, original.result.manifest.result_fingerprint);
  assert.deepEqual(repeat.request, original.request);
  assert.deepEqual(repeat.result.claim_graph, original.result.claim_graph);
});
