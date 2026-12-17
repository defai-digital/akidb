// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runGroupComparison } from '../src/session-comparison.mjs';
import { toObservation } from '../src/observations.mjs';
import { compareGroups } from '../src/statistics.mjs';

const period = { start: '2025-11-01', end_exclusive: '2025-12-01' };
const group_dimension = 'cohort';
const unit_dimension = 'account';
const evidence = { evidence_id: 'unit-aggregates', operator: 'catalog_aggregate' };
const model = {
  dimensions: { cohort: { type: 'VARCHAR' }, account: { type: 'BIGINT' } },
  metrics: { orders: { aggregation: 'count' }, sales: { aggregation: 'sum' }, rate: { aggregation: 'ratio_of_sums' } },
};
const request = {
  goal: 'compare_groups', metric: 'orders', unit: 'orders', period, group_dimension, unit_dimension,
  groups: ['Beta group', 'Alpha group', 'Gamma group'], minimum_units: 3, design_version: 7, budget: { max_queries: 1 },
};
const counts = {
  'Beta group': [7, 8, 9], 'Alpha group': [1, 1, 2], 'Gamma group': [2, 3, 4],
};
const population = Object.entries(counts).flatMap(([cohort, values], group) => values.map((value, unit) => ({
  cohort, account: String(1_000_000_000_000 + group * 100 + unit), orders: String(value),
})));

function response(rows, options = {}) {
  return { result: { exact: true, rows, groups_evaluated: rows.length, warnings: [], ...options }, evidence };
}

test('comparison gives each declared unit equal weight and evaluates the full predeclared family', async () => {
  const calls = [];
  const related = [{ ...population[0], cohort: 'Outside family', orders: null }, { cohort: null, account: null, orders: null }];
  const result = await runGroupComparison(model, request, async (...args) => {
    calls.push(args);
    return response([...related, ...population.toReversed()], { warnings: ['SOURCE_OWNER_WARNING'] });
  });
  assert.deepEqual(calls, [[period, [group_dimension, unit_dimension]]]);
  assert.equal(result.outcome, 'verified');
  assert.deepEqual(result.claims, []);
  assert.deepEqual(result.evidence, [evidence]);
  assert.deepEqual(result.warnings, ['SOURCE_OWNER_WARNING']);
  const expected = compareGroups({ design: 'independent', confidence: 0.95,
    groups: request.groups.map(name => ({ name, values: counts[name] })) });
  assert.deepEqual(result.comparison, { ...expected, group_dimension, unit_dimension, design_version: 7, minimum_units: 3,
    causal_claim: false, evidence_ids: [evidence.evidence_id] });
  const publicReport = JSON.stringify(result);
  assert.ok(population.every(row => !publicReport.includes(row.account)));
  assert.ok(!publicReport.includes('Outside family'));
  assert.ok(!publicReport.includes('"values"'));
});

test('comparison supports decimal sums and carries Welch warnings through the result', async () => {
  const groupNames = request.groups.slice(0, 2);
  const rows = groupNames.flatMap((cohort, group) => Array.from({ length: 500 }, (_, i) => ({
    cohort, account: String(group * 500 + i), sales: (group * 100 + i % 2 / 10).toFixed(2),
  })));
  const result = await runGroupComparison(model, { ...request, metric: 'sales', groups: groupNames }, async () => response(rows));
  assert.equal(result.outcome, 'verified');
  assert.deepEqual(result.comparison.warnings, ['P_VALUE_UNDERFLOW']);
  assert.deepEqual(result.warnings, ['P_VALUE_UNDERFLOW']);
  assert.equal(result.comparison.family_size, 1);
  assert.equal(result.comparison.contrasts[0].difference, -100);
});

test('missing or overlapping units, missing samples and zero standard error withhold the family', async () => {
  const outside = { cohort: 'outside', account: population[0].account, orders: null };
  const [first, second, third, fourth, ...rest] = population;
  const cases = [
    ['MISSING_UNIT_IDENTITY', [{ ...first, account: null }, second, third, fourth, ...rest]],
    ['OVERLAPPING_UNITS', [{ ...first, account: fourth.account }, second, third, fourth, ...rest]],
    ['MISSING_OBSERVATIONS', [{ ...first, orders: null }, second, third, fourth, ...rest]],
    ['INSUFFICIENT_SAMPLE', population.slice(1)],
    ['INSUFFICIENT_SAMPLE', population.filter(row => row.cohort !== 'Gamma group')],
    ['ZERO_STANDARD_ERROR', population.map(row => ({ ...row, orders: row.cohort === 'Alpha group' ? '2' : '1' }))],
  ];
  for (const [warning, rows] of cases) {
    const result = await runGroupComparison(model, request, async () => response([...rows, outside]));
    assert.equal(result.outcome, 'insufficient_data', warning);
    assert.deepEqual(result.claims, []);
    assert.ok(result.warnings.includes(warning));
    assert.deepEqual(result.evidence, [evidence]);
    assert.ok(!Object.hasOwn(result, 'comparison'));
  }
});

test('decimal scale padding must not exclude exactly representable units', async () => {
  const values = new Map();
  for (const value of ['1.0000000000000000', '9007199254740991.0', '-1000000000000000.0',
    '900719925474099.125', '1', '0.00000000000000000000000000000000000000']) {
    assert.equal(toObservation(value, values), Number(value));
  }
  for (const value of ['900719925474099.3751', '90071992547409.94', '9007199254740992.0', '-9007199254740992']) {
    assert.equal(toObservation(value, values), null);
  }
  const rows = population.map(({ orders, ...keys }) => ({ ...keys, sales: orders + '.0000000000000000' }));
  const result = await runGroupComparison(model, { ...request, metric: 'sales' }, async () => response(rows));
  assert.equal(result.outcome, 'verified');
  assert.equal(result.comparison.groups[0].mean, 8);
});

test('catalog precision checks span all declared cohorts', async () => {
  const rows = population.map(({ orders, ...row }) => ({ ...row, sales: orders + '.00' }));
  // Individually these values round-trip at their own scales, but both map to the same double.
  rows[0].sales = '90071992547409.9';
  rows[3].sales = '90071992547409.91';
  const collision = await runGroupComparison(model, { ...request, metric: 'sales' }, async () => response(rows));
  assert.ok(collision.warnings.includes('UNSAFE_COMPARISON_VALUE'));
  assert.equal(collision.outcome, 'insufficient_data');
  assert.ok(!Object.hasOwn(collision, 'comparison'));
  const huge = await runGroupComparison(model, request, async () => response([
    { ...population[0], orders: '9007199254740992' }, ...population.slice(1),
  ]));
  assert.ok(huge.warnings.includes('UNSAFE_COMPARISON_VALUE'));
  assert.equal(huge.outcome, 'insufficient_data');
});

test('exact row shape rejects duplicates, invalid typed values and truncated families', async () => {
  const results = [
    response([...population, population[0]]),
    response([...population, { cohort: 'outside' }]),
    response([{ ...population[0], account: 1 }, ...population.slice(1)]),
    response([{ ...population[0], account: 'wrong' }, ...population.slice(1)]),
    response([{ ...population[0], orders: 1 }, ...population.slice(1)]),
    response([{ ...population[0], orders: '-1' }, ...population.slice(1)]),
    response([{ ...population[0], orders: '1.0' }, ...population.slice(1)]),
    response(population, { exact: false }),
    response(population, { groups_evaluated: population.length + 1 }),
  ];
  for (const reply of results) {
    await assert.rejects(runGroupComparison(model, request, async () => reply), { code: 'INVALID_RESULT' });
  }
});

test('coverage and primitive metric gates apply before any unit read', async () => {
  const read = () => assert.fail('A gated comparison read unit observations');
  assert.deepEqual(await runGroupComparison(model, request, read, { coverageWarning: 'COVERAGE_UNKNOWN' }), {
    outcome: 'insufficient_data', claims: [], evidence: [], warnings: ['COVERAGE_UNKNOWN'],
  });
  assert.deepEqual(await runGroupComparison(model, { ...request, metric: 'rate' }, read), {
    outcome: 'insufficient_data', claims: [], evidence: [], warnings: ['UNSUPPORTED_COMPARISON_METRIC'],
  });
  const result = await runGroupComparison(model, request, async () => response(population, { warnings: ['OUTSIDE_COVERAGE'] }));
  assert.deepEqual(result, { outcome: 'insufficient_data', claims: [], evidence: [evidence], warnings: ['OUTSIDE_COVERAGE'] });
  await assert.rejects(runGroupComparison(model, { ...request, budget: { max_queries: 0 } }, read), { code: 'LIMIT_EXCEEDED' });
});
