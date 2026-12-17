// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { getAnalysisEvidence, replayAnalysis, startAnalysis } from 'akidb-a';
import { model, policy, tables } from './support/catalog.mjs';
import { loadEngine, withDirect, withFixture } from './support/duckdb.mjs';

const baseline_period = { start: '2026-10-01', end_exclusive: '2026-11-01' };
const period = { start: '2026-11-01', end_exclusive: '2026-12-01' };
const snapshot = { ...policy.snapshot, coverage: { start: baseline_period.start, end_exclusive: period.end_exclusive } };
const reuse = { principal_id: 'coverage-analyst', policy_version: 'visible-v1', source_version: 'orders-v7', data_revision: 'oct-nov' };
const timed = { dataset: model.dataset, baseline_period, period };
const quality = { ...timed, goal: 'profile_quality', metric: 'orders', time_dimension: 'month',
  allowed_dimensions: ['account', 'status'] };
const ratio = { ...timed, goal: 'diagnose_change', metric: 'per_unit', drill_down: true, allowed_dimensions: ['status', 'flag'] };
const compare = { goal: 'compare_groups', dataset: model.dataset, metric: 'sales', period,
  group_dimension: 'status', unit_dimension: 'account', groups: ['control', 'pilot'] };
const comparison_design = { design: 'independent', version: 1, metric: compare.metric, group_dimension: compare.group_dimension,
  unit_dimension: compare.unit_dimension, groups: compare.groups, minimum_units: 3 };
const population_gate = { metric: 'orders', time_dimension: 'month', minimum_per_bucket: 2 };

const seed = tables + `
  INSERT INTO orders
    SELECT 'cedar', row_number() OVER (), CASE WHEN offset_amount = 10 AND account = 'pilot-3'
        THEN 'private-account-pilot-new' ELSE 'private-account-' || account END,
      placed, amount + offset_amount, quantity, cohort, true
    FROM (VALUES ('2026-10-01', 0, 1), ('2026-11-01', 10, 2)) windows(placed, offset_amount, quantity),
      (VALUES ('control-1', 1, 'control'), ('control-2', 2, 'control'), ('control-3', 3, 'control'),
        ('pilot-1', 11, 'pilot'), ('pilot-2', 12, 'pilot'), ('pilot-3', 13, 'pilot')) units(account, amount, cohort);
  INSERT INTO orders VALUES
    ('CEDAR', 200, 'private-foreign', '2026-11-01', 9000, 1, 'control', true),
    ('cedar', 201, 'private-void', '2026-11-01', 9000, 1, 'pilot', false);
`;

const engine = loadEngine();
const withOrders = (run, change = '') => withFixture(engine, seed + change, path => withDirect(engine, path, run));
const start = async (goal, host) => (await startAnalysis(model, goal, host)).result;

function owner(read, options = {}, revise = () => ({})) {
  const approved = [];
  const reads = [];
  return { approved, reads, host: {
    retain_for_replay: true, ...options,
    authorize(plan, _signal, operation) {
      const receipt = { plan, operation };
      approved.push(receipt);
      return { ...policy, dataset: model, reuse, snapshot, ...revise(receipt), read(...args) {
        reads.push(receipt);
        return read(...args);
      } };
    },
  } };
}

const redact = session => assert.doesNotMatch(JSON.stringify(session),
  /private-(?:account|foreign|void)|drifted-account|\b(?:account_id|workspace_id|constraints|SELECT|ratio_components|rows)\b/);

async function reproduce(original, read, options = {}) {
  const { approved, host, reads } = owner(read, options);
  const handle = await replayAnalysis(model, original, host);
  const next = await handle.result;
  assert.equal(next.status, 'completed', JSON.stringify(next));
  assert.equal(next.session_id, handle.id);
  assert.notEqual(next.session_id, original.session_id);
  assert.equal(next.result.outcome, original.result.outcome);
  const { manifest, evidence } = original.result;
  assert.equal(next.result.manifest.replay_of, original.session_id);
  assert.notEqual(next.result.manifest.manifest_id, manifest.manifest_id);
  assert.equal(next.result.manifest.plan_fingerprint, manifest.plan_fingerprint);
  assert.equal(next.result.manifest.result_fingerprint, manifest.result_fingerprint);
  assert.deepEqual(next.result.warnings, original.result.warnings);
  assert.equal(next.result.evidence.length, evidence.length);
  for (const [i, record] of next.result.evidence.entries()) {
    assert.notEqual(record.evidence_id, evidence[i].evidence_id);
    assert.notEqual(record.query_id, evidence[i].query_id);
    assert.equal(record.query_fingerprint, evidence[i].query_fingerprint);
    assert.equal(record.manifest_ref, next.result.manifest.manifest_id);
  }
  assert.equal(reads.length, evidence.length);
  assert.ok(reads.every(receipt => approved.includes(receipt)));
  redact(original);
  redact(next);
  return next;
}

function checkGraph(result, expected) {
  assert.ok(Object.isFrozen(result.claim_graph));
  assert.deepEqual(result.claim_graph.map(({ path, operator, evidence_indices }) => [path, operator, evidence_indices]), expected);
  assert.equal(new Set(result.claim_graph.map(node => node.claim_id)).size, expected.length);
  for (const node of result.claim_graph) {
    assert.ok(Object.isFrozen(node) && Object.isFrozen(node.evidence_indices));
    const value = node.path.slice(1).split('/').reduce((parent, key) => parent[key], result);
    assert.ok(value);
    assert.deepEqual(node.evidence_indices.map(index => result.evidence[index].evidence_id), value.evidence_ids);
    if (value.claim_id) assert.equal(node.claim_id, value.claim_id);
    const parent = node.path.startsWith('/quality/dimensions/')
      ? result.claim_graph.find(item => item.path === '/quality').claim_id : value.parent_claim_id;
    assert.equal(node.parent_claim_id, parent);
  }
}

test('quality results replay and profile evidence reauthorizes the original profile operation', async () => {
  await withOrders(async read => {
    const original = await start(quality, owner(read).host);
    assert.equal(original.status, 'completed');
    assert.equal(original.result.outcome, 'verified');
    assert.deepEqual(original.result.quality.dimensions[0].distribution_shift,
      { method: 'total_variation', numerator: '1', denominator: '6' });
    const next = await reproduce(original, read);
    checkGraph(next.result, [
      ['/quality', 'catalog_aggregate', [0, 1]],
      ['/quality/dimensions/0', 'total_variation', [2, 3]],
      ['/quality/dimensions/1', 'total_variation', [4, 5]],
    ]);

    const profile = next.result.evidence.find(record => record.operator === 'catalog_profile' &&
      record.dimension === 'account' && record.window === 'baseline');
    const { host, approved, reads } = owner(read);
    assert.equal(await getAnalysisEvidence(model, next, profile.evidence_id, host), profile);
    assert.equal(approved.length, 2);
    assert.equal(approved[0].operation, 'analyze');
    assert.equal(approved[1].operation, 'profile');
    assert.equal(approved[1].plan.field, 'account');
    assert.equal(approved[1].plan.period.start, baseline_period.start);
    assert.equal(approved[1].plan.period.end_exclusive, baseline_period.end_exclusive);
    assert.deepEqual(reads, []);

    const denied = owner(read, {}, ({ operation, plan }) => operation === 'profile' && plan.field === 'account'
      ? { profiles: ['status'] } : {});
    await assert.rejects(getAnalysisEvidence(model, next, profile.evidence_id, denied.host), { code: 'ACCESS_DENIED' });
    await assert.rejects(replayAnalysis(model, next, denied.host), { code: 'ACCESS_DENIED' });
    assert.deepEqual(denied.reads, []);
  });
});

test('group comparison replay pins the attested design and reauthorizes both dimensions', async () => {
  await withOrders(async read => {
    const options = { comparison_design };
    const original = await start(compare, owner(read, options).host);
    assert.equal(original.status, 'completed');
    assert.equal(original.result.outcome, 'verified');
    const next = await reproduce(original, read, options);
    assert.deepEqual(next.result.comparison.contrasts, original.result.comparison.contrasts);
    assert.equal(next.result.comparison.contrasts[0].difference, -10);
    checkGraph(next.result, [['/comparison', 'welch_t', [0]]]);

    const [evidence] = next.result.evidence;
    const checked = owner(read, options);
    assert.equal(await getAnalysisEvidence(model, next, evidence.evidence_id, checked.host), evidence);
    assert.equal(checked.approved.length, 2);
    assert.equal(checked.approved[1].operation, 'analyze');
    assert.deepEqual(checked.approved[1].plan.group_by, ['status', 'account']);
    assert.deepEqual(checked.reads, []);
    const changed = owner(read, { comparison_design: { ...comparison_design, version: 2 } });
    await assert.rejects(getAnalysisEvidence(model, next, evidence.evidence_id, changed.host), { code: 'ACCESS_DENIED' });
    await assert.rejects(replayAnalysis(model, next, changed.host), { code: 'ACCESS_DENIED' });
    assert.deepEqual(changed.reads, []);
  });
});

test('ratio replay reproduces contributions or the insufficient population result under the same floor', async () => {
  await withOrders(async read => {
    for (const minimum_per_bucket of [2, 7]) {
      const options = { allow_ratio_contributions: true, population_gate: { ...population_gate, minimum_per_bucket } };
      const original = await start(ratio, owner(read, options).host);
      assert.equal(original.status, 'completed');
      const next = await reproduce(original, read, options);
      const { population, claims, evidence, outcome, warnings } = next.result;
      assert.deepEqual([population.baseline.row_count, population.assessment.row_count], ['6', '6']);
      const graph = [['/population', 'catalog_population', [0, 1]]];
      if (minimum_per_bucket === 2) {
        assert.equal(outcome, 'verified');
        assert.deepEqual(claims.map(({ group, delta }) => [group, delta]), [
          [{}, '1.50000000'], [{ status: 'control' }, '0.75000000'], [{ status: 'pilot' }, '0.75000000'],
          [{ status: 'control', flag: 'true' }, '0.75000000'],
        ]);
        assert.equal(claims[3].parent_claim_id, claims[1].claim_id);
        graph.push(['/claims/0', 'symmetric_ratio_change', [2, 3]],
          ['/claims/1', 'symmetric_ratio_change', [2, 3, 4, 5]], ['/claims/2', 'symmetric_ratio_change', [2, 3, 4, 5]],
          ['/claims/3', 'symmetric_ratio_change', [2, 3, 4, 5, 6, 7]]);
      } else {
        assert.equal(outcome, 'insufficient_data');
        assert.ok(warnings.includes('INSUFFICIENT_POPULATION'));
        assert.deepEqual(claims, []);
        assert.equal(evidence.length, 2);
        assert.deepEqual([population.baseline.low_buckets, population.assessment.low_buckets], [1, 1]);
      }
      checkGraph(next.result, graph);

      const [record] = evidence;
      const checked = owner(read, options);
      assert.equal(await getAnalysisEvidence(model, next, record.evidence_id, checked.host), record);
      assert.deepEqual(checked.approved[1].plan.metrics, ['orders']);
      assert.deepEqual(checked.approved[1].plan.group_by, ['month']);
      assert.deepEqual(checked.reads, []);

      for (const amendment of [{ allow_ratio_contributions: false },
        { population_gate: { ...population_gate, minimum_per_bucket: minimum_per_bucket + 1 } }]) {
        const changed = owner(read, { ...options, ...amendment });
        await assert.rejects(replayAnalysis(model, next, changed.host), { code: 'ACCESS_DENIED' });
        await assert.rejects(getAnalysisEvidence(model, next, record.evidence_id, changed.host), { code: 'ACCESS_DENIED' });
        assert.deepEqual(changed.reads, []);
      }
    }
  });
});

test('same-label profile input drift and cancelled replay never publish claims or evidence', { timeout: 5000 }, async () => {
  await withOrders(async read => {
    const original = await start(quality, owner(read).host);
    assert.equal(original.status, 'completed');
    const evidenceId = original.result.evidence[0].evidence_id;
    async function withheld(handle, status, error, host) {
      const session = await handle.result;
      assert.equal(session.status, status);
      assert.equal(session.error, error);
      assert.equal(Object.hasOwn(session, 'result'), false);
      assert.doesNotMatch(JSON.stringify(session), /"claim_graph"|"evidence"|"claims"/);
      await assert.rejects(getAnalysisEvidence(model, session, evidenceId, host), { code: 'UNKNOWN_EVIDENCE' });
      await assert.rejects(replayAnalysis(model, session, host), { code: 'REPLAY_UNAVAILABLE' });
    }

    await withOrders(async changedRead => {
      const { host, reads } = owner(changedRead);
      const before = await start(quality, host);
      assert.equal(before.result.manifest.result_fingerprint, original.result.manifest.result_fingerprint);
      const completedReads = reads.length;
      await withheld(await replayAnalysis(model, original, host), 'failed', 'INVALID_RESULT', host);
      assert.ok(reads.slice(completedReads).some(receipt => receipt.operation === 'profile' && receipt.plan.field === 'account'));
    }, "UPDATE orders SET account_id = replace(account_id, 'private-account-', 'drifted-account-');");

    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const { host } = owner(async (sql, bindings, signal) => {
      entered.resolve(signal);
      await release.promise;
      signal.throwIfAborted();
      return read(sql, bindings, signal);
    });
    const replay = await replayAnalysis(model, original, host);
    try {
      const signal = await Promise.race([entered.promise, replay.result.then(({ status, error }) => {
        assert.fail(`replay ended before a read (${status}, ${error})`);
      })]);
      replay.cancel();
      assert.equal(signal.aborted, true);
      release.resolve();
      await withheld(replay, 'cancelled', 'CANCELLED', host);
    } finally {
      release.resolve();
    }
  });
});
