// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { replayAnalysis, startAnalysis } from 'akidb-a';
import { model, policy } from './support/catalog.mjs';

const goal = {
  goal: 'diagnose_change', dataset: model.dataset, metric: 'sales',
  baseline_period: { start: '2026-10-01', end_exclusive: '2026-11-01' },
  period: { start: '2026-11-01', end_exclusive: '2026-12-01' },
  allowed_dimensions: ['status', 'account'], drill_down: true, budget: { top_k: 10 },
};
const snapshot = {
  ...policy.snapshot,
  coverage: { start: goal.baseline_period.start, end_exclusive: goal.period.end_exclusive },
};
const reuse = { principal_id: 'adaptive-reader', policy_version: 'p1', source_version: 's1', data_revision: '1' };
const integrity = { valid_source: true, valid_grain: true, valid_relationships: true };

// Status leading change is +50.00 while account leading change is +100.00,
// and both dimensions sum to the overall +40.00 change.
const stronger = [
  { status: 'A', account: 'x', before: 10000, after: 16000 },
  { status: 'A', account: 'y', before: 5000, after: 4000 },
  { status: 'B', account: 'x', before: 1000, after: 5000 },
  { status: 'B', account: 'y', before: 6000, after: 1000 },
];
// Both dimensions have a +10.00 leading change, so supplied order breaks the tie.
const tied = [
  { status: 'A', account: 'x', before: 1000, after: 1500 },
  { status: 'A', account: 'y', before: 1000, after: 1500 },
  { status: 'B', account: 'x', before: 1000, after: 1500 },
  { status: 'B', account: 'y', before: 1000, after: 1500 },
];

function fixed(cents) {
  const sign = cents < 0 ? '-' : '';
  const value = Math.abs(cents);
  return sign + Math.floor(value / 100) + '.' + String(value % 100).padStart(2, '0');
}

function matches(cell, filter) {
  if (filter.op === 'is_null') return cell[filter.dimension] === null;
  if (filter.op === 'not_null') return cell[filter.dimension] !== null;
  return cell[filter.dimension] === filter.value;
}

function readFor(plan, cells) {
  const side = plan.period.start === goal.baseline_period.start ? 'before' : 'after';
  const filtered = cells.filter(cell => (plan.filters ?? []).every(filter => matches(cell, filter)));
  if (!plan.group_by.length) {
    const total = filtered.reduce((sum, cell) => sum + cell[side], 0);
    return [{ ...integrity, output_rows: 1n, level_id: 0n, m0_0: fixed(total) }];
  }
  const dimension = plan.group_by[0];
  const groups = new Map();
  for (const cell of filtered) {
    groups.set(cell[dimension], (groups.get(cell[dimension]) ?? 0) + cell[side]);
  }
  return [...groups].map(([key, value]) => ({
    ...integrity, output_rows: BigInt(groups.size), level_id: 0n, d0: key, m0_0: fixed(value),
  }));
}

function hostFor(cells, { retain = false, approved = [], reads = [] } = {}) {
  return {
    ...(retain && { retain_for_replay: true }),
    authorize(plan, _signal, operation) {
      const receipt = { plan, operation };
      approved.push(receipt);
      return {
        ...policy, dataset: model, snapshot,
        ...(retain && { reuse }),
        read() {
          reads.push(receipt);
          return readFor(plan, cells);
        },
      };
    },
  };
}

const run = (input, host) => startAnalysis(model, input, host).then(handle => handle.result);

test('validate dimension_order only with single-path drill_down', async () => {
  for (const input of [
    { drill_down: false, dimension_order: 'adaptive' },
    { drill_down: false, dimension_order: 'supplied' },
    { drill_down: true, max_branches: 2, dimension_order: 'adaptive' },
    { drill_down: true, max_branches: 2, dimension_order: 'supplied' },
    { drill_down: true, dimension_order: 'random' },
  ]) {
    await assert.rejects(run({ ...goal, ...input }, hostFor(stronger)), { code: 'INVALID_REQUEST' });
  }
  const explicit = await run({ ...goal, max_branches: 1, dimension_order: 'adaptive' }, hostFor(stronger));
  assert.equal(explicit.status, 'completed', explicit.error);
});

test('supplied is the default and preserves legacy output and fingerprints', async () => {
  const omitted = await run(goal, hostFor(stronger));
  const supplied = await run({ ...goal, dimension_order: 'supplied' }, hostFor(stronger));
  assert.equal(omitted.status, 'completed');
  assert.equal(supplied.status, 'completed');
  assert.deepEqual(supplied.request, omitted.request);
  assert.equal(Object.hasOwn(omitted.request, 'dimension_order'), false);
  assert.equal(supplied.result.manifest.plan_fingerprint, omitted.result.manifest.plan_fingerprint);
  assert.equal(supplied.result.manifest.result_fingerprint, omitted.result.manifest.result_fingerprint);
  assert.deepEqual(supplied.result.claims.map(({ group, delta }) => [group, delta]),
    omitted.result.claims.map(({ group, delta }) => [group, delta]));
  assert.ok(omitted.result.claims.every(claim => !Object.hasOwn(claim, 'dimension_selection')));
  assert.ok(!omitted.result.warnings.includes('ADAPTIVE_SELECTION'));
  assert.deepEqual(omitted.result.claims.map(claim => [claim.group, claim.delta]), [
    [{}, '40.00'], [{ status: 'A' }, '50.00'], [{ status: 'B' }, '-10.00'],
    [{ status: 'A', account: 'x' }, '60.00'], [{ status: 'A', account: 'y' }, '-10.00'],
  ]);
  const adaptive = await run({ ...goal, dimension_order: 'adaptive' }, hostFor(stronger));
  assert.equal(adaptive.request.dimension_order, 'adaptive');
  assert.notEqual(adaptive.result.manifest.plan_fingerprint, omitted.result.manifest.plan_fingerprint);
  assert.notEqual(adaptive.result.manifest.result_fingerprint, omitted.result.manifest.result_fingerprint);
});

test('adaptive chooses a stronger later dimension and authorizes and marks every candidate', async () => {
  const approved = [];
  const reads = [];
  const session = await run({ ...goal, dimension_order: 'adaptive' },
    hostFor(stronger, { approved, reads }));
  assert.equal(session.status, 'completed', session.error);
  const { claims, evidence, warnings, outcome } = session.result;
  assert.equal(outcome, 'verified');
  assert.ok(warnings.includes('ADAPTIVE_SELECTION'));
  assert.deepEqual(claims.map(claim => [claim.group, claim.delta, claim.total_delta]), [
    [{}, '40.00', '40.00'],
    [{ account: 'x' }, '100.00', '40.00'],
    [{ account: 'y' }, '-60.00', '40.00'],
    [{ account: 'x', status: 'A' }, '60.00', '100.00'],
    [{ account: 'x', status: 'B' }, '40.00', '100.00'],
  ]);
  assert.deepEqual(claims[1].dimension_selection, {
    order: 'adaptive',
    candidates: [
      { dimension: 'status', leading_contribution: '50.00' },
      { dimension: 'account', leading_contribution: '100.00' },
    ],
  });
  assert.deepEqual(claims[2].dimension_selection, claims[1].dimension_selection);
  assert.deepEqual(claims[3].dimension_selection, {
    order: 'adaptive', candidates: [{ dimension: 'status', leading_contribution: '60.00' }],
  });
  assert.equal(claims[3].parent_claim_id, claims[1].claim_id);
  assert.equal(claims[4].parent_claim_id, claims[1].claim_id);

  assert.equal(evidence.length, 8);
  assert.deepEqual(evidence.map(entry => [entry.dimension, entry.window, entry.candidate === true]), [
    [null, 'baseline', false], [null, 'assessment', false],
    ['status', 'baseline', true], ['status', 'assessment', true],
    ['account', 'baseline', false], ['account', 'assessment', false],
    ['status', 'baseline', false], ['status', 'assessment', false],
  ]);
  assert.deepEqual(claims[1].evidence_ids,
    [...claims[0].evidence_ids, ...evidence.slice(4, 6).map(entry => entry.evidence_id)]);
  assert.deepEqual(claims[3].evidence_ids,
    [...claims[1].evidence_ids, ...evidence.slice(6, 8).map(entry => entry.evidence_id)]);

  assert.equal(reads.length, 8);
  assert.ok(reads.every(receipt => approved.includes(receipt)));
  assert.deepEqual(reads.map(({ plan }) => [plan.group_by, plan.filters ?? []]), [
    [[], []], [[], []],
    [['status'], []], [['status'], []],
    [['account'], []], [['account'], []],
    [['status'], [{ dimension: 'account', op: 'eq', value: 'x' }]],
    [['status'], [{ dimension: 'account', op: 'eq', value: 'x' }]],
  ]);
  assert.equal(session.budget_usage.queries, 8);
  assert.equal(session.budget_usage.depth, 2);
});

test('adaptive breaks an equal leading contribution tie by supplied order', async () => {
  const session = await run({ ...goal, dimension_order: 'adaptive' }, hostFor(tied));
  assert.equal(session.status, 'completed', session.error);
  const { claims } = session.result;
  assert.deepEqual(claims.map(({ group, delta }) => [group, delta]), [
    [{}, '20.00'], [{ status: 'A' }, '10.00'], [{ status: 'B' }, '10.00'],
    [{ status: 'A', account: 'x' }, '5.00'], [{ status: 'A', account: 'y' }, '5.00'],
  ]);
  assert.deepEqual(claims[1].dimension_selection.candidates, [
    { dimension: 'status', leading_contribution: '10.00' },
    { dimension: 'account', leading_contribution: '10.00' },
  ]);
});

test('adaptive stops with a partial result when candidate pairs exceed the query budget', async () => {
  for (const [max_queries, queries, depth, groups, claimed] of [
    [5, 2, 0, [[{}, '40.00']], 2],
    [6, 6, 1, [[{}, '40.00']], 6],
  ]) {
    const reads = [];
    const session = await run({ ...goal, dimension_order: 'adaptive', budget: { top_k: 10, max_queries } },
      hostFor(stronger, { reads }));
    assert.equal(session.status, 'partial', session.error);
    assert.equal(session.result.outcome, 'partial');
    assert.ok(session.result.warnings.includes('ADAPTIVE_SELECTION'));
    assert.ok(session.result.warnings.includes('QUERY_BUDGET_LIMIT'));
    assert.equal(session.budget_usage.queries, queries);
    assert.equal(session.budget_usage.depth, depth);
    assert.equal(session.result.evidence.length, queries);
    assert.equal(reads.length, queries);
    if (claimed === 2) {
      assert.deepEqual(session.result.claims.map(({ group, delta }) => [group, delta]), groups);
    } else {
      assert.deepEqual(session.result.claims.map(({ group, delta }) => [group, delta]), [
        [{}, '40.00'], [{ account: 'x' }, '100.00'], [{ account: 'y' }, '-60.00'],
      ]);
    }
  }
});

test('adaptive levels retain truncation remainders and reconcile them to their parents', async () => {
  const session = await run({ ...goal, dimension_order: 'adaptive', budget: { top_k: 1 } },
    hostFor(stronger));
  assert.equal(session.status, 'completed', session.error);
  const { claims, remainders, warnings } = session.result;
  assert.ok(warnings.includes('TOP_K_TRUNCATED'));
  assert.ok(warnings.includes('ADAPTIVE_SELECTION'));
  assert.deepEqual(claims.map(({ group, delta }) => [group, delta]), [
    [{}, '40.00'], [{ account: 'x' }, '100.00'], [{ account: 'x', status: 'A' }, '60.00'],
  ]);
  assert.deepEqual(remainders.map(({ dimension, delta, total_delta }) => [dimension, delta, total_delta]), [
    ['account', '-60.00', '40.00'],
    ['status', '40.00', '100.00'],
  ]);
  assert.equal(remainders[0].parent_claim_id, undefined);
  assert.equal(remainders[1].parent_claim_id, claims[1].claim_id);
  assert.deepEqual(remainders[0].dimension_selection, claims[1].dimension_selection);
  assert.deepEqual(remainders[1].dimension_selection, claims[2].dimension_selection);
  assert.equal(remainders[0].evidence_ids.length, claims[1].evidence_ids.length);
  assert.deepEqual(remainders[0].evidence_ids, claims[1].evidence_ids);
  assert.deepEqual(remainders[1].evidence_ids, claims[2].evidence_ids);
});

test('adaptive ratio drill-down selects by exact unrounded leaders and reconciles children', async () => {
  const cells = [
    { status: 'A', account: 'x', beforeN: 10000, afterN: 16000, beforeD: 1, afterD: 1 },
    { status: 'A', account: 'y', beforeN: 5000, afterN: 4000, beforeD: 1, afterD: 1 },
    { status: 'B', account: 'x', beforeN: 1000, afterN: 5000, beforeD: 1, afterD: 1 },
    { status: 'B', account: 'y', beforeN: 6000, afterN: 1000, beforeD: 1, afterD: 1 },
  ];
  const host = {
    allow_ratio_contributions: true,
    authorize(plan) {
      const side = plan.period.start === goal.baseline_period.start ? 'before' : 'after';
      const filtered = cells.filter(cell => (plan.filters ?? []).every(filter => matches(cell, filter)));
      const readRows = () => {
        if (!plan.group_by.length) {
          const numerator = filtered.reduce((sum, cell) => sum + cell[side + 'N'], 0);
          const denominator = filtered.reduce((sum, cell) => sum + cell[side + 'D'], 0);
          return [{ ...integrity, output_rows: 1n, level_id: 0n,
            m0_0: fixed(numerator), m0_1: String(denominator) }];
        }
        const dimension = plan.group_by[0];
        const groups = new Map();
        for (const cell of filtered) {
          const current = groups.get(cell[dimension]) ?? { n: 0, d: 0 };
          groups.set(cell[dimension], { n: current.n + cell[side + 'N'], d: current.d + cell[side + 'D'] });
        }
        return [...groups].map(([key, { n, d }]) => ({
          ...integrity, output_rows: BigInt(groups.size), level_id: 0n, d0: key,
          m0_0: fixed(n), m0_1: String(d),
        }));
      };
      return { ...policy, dataset: model, snapshot, allow_ratio_contributions: true, read: readRows };
    },
  };
  const session = await run({ ...goal, metric: 'per_unit', dimension_order: 'adaptive' }, host);
  assert.equal(session.status, 'completed', session.error);
  const { claims, outcome, warnings } = session.result;
  assert.equal(outcome, 'verified');
  assert.ok(warnings.includes('ADAPTIVE_SELECTION'));
  assert.deepEqual(claims.map(({ group, delta }) => [group, delta]), [
    [{}, '10.00000000'],
    [{ account: 'x' }, '25.00000000'],
    [{ account: 'y' }, '-15.00000000'],
    [{ account: 'x', status: 'A' }, '15.00000000'],
    [{ account: 'x', status: 'B' }, '10.00000000'],
  ]);
  assert.deepEqual(claims[1].dimension_selection, {
    order: 'adaptive',
    candidates: [
      { dimension: 'status', leading_contribution: '12.50000000' },
      { dimension: 'account', leading_contribution: '25.00000000' },
    ],
  });
});

test('adaptive sessions replay to the same fingerprint and reject changed source facts', async () => {
  const originalHost = hostFor(stronger, { retain: true });
  const original = await run({ ...goal, dimension_order: 'adaptive' }, originalHost);
  assert.equal(original.status, 'completed', original.error);
  const replayHost = hostFor(stronger, { retain: true });
  const handle = await replayAnalysis(model, original, replayHost);
  const replay = await handle.result;
  assert.equal(replay.status, 'completed', replay.error);
  assert.equal(replay.result.manifest.replay_of, original.session_id);
  assert.equal(replay.result.manifest.plan_fingerprint, original.result.manifest.plan_fingerprint);
  assert.equal(replay.result.manifest.result_fingerprint, original.result.manifest.result_fingerprint);
  assert.deepEqual(replay.result.claims.map(({ group, delta, dimension_selection }) =>
    [group, delta, dimension_selection]), original.result.claims.map(({ group, delta, dimension_selection }) =>
    [group, delta, dimension_selection]));
  assert.deepEqual(replay.result.warnings, original.result.warnings);

  const changed = stronger.map(cell => cell.account === 'x' && cell.status === 'A' && cell.before === 10000
    ? { ...cell, after: cell.after + 1000 } : cell);
  const rejected = await (await replayAnalysis(model, original, hostFor(changed, { retain: true }))).result;
  assert.equal(rejected.status, 'failed');
  assert.equal(rejected.error, 'INVALID_RESULT');
  assert.equal(rejected.result, undefined);
});
