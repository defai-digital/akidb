// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPopulation, validatePopulation } from '../src/population-gate.mjs';

const span = (start, end_exclusive) => ({ start, end_exclusive, timezone: 'UTC' });
const request = {
  baseline_period: span('2026-01-01', '2026-01-05'), period: span('2026-02-02', '2026-02-05'),
  population_gate: { metric: 'orders', metric_version: 1, time_dimension: 'day', bucket: 'day', minimum_per_bucket: 4 },
};
const baselineRows = [['2026-01-04', '9'], ['2026-01-01', '3'], ['2026-01-03', '4']];
const assessmentRows = [['2026-02-04', '4'], ['2026-02-02', '4'], ['2026-02-03', '1']];

function replies(request, before, after, warnings = [[], []]) {
  const calls = [];
  const { time_dimension, metric } = request.population_gate;
  async function execute(period, groupBy, options) {
    calls.push([period, groupBy, options]);
    const baseline = period === request.baseline_period;
    const rows = (baseline ? before : after).map(([date, count]) => ({ [time_dimension]: date, [metric]: count }));
    const window = baseline ? 'baseline' : 'assessment';
    return { result: { exact: true, rows, groups_evaluated: rows.length, warnings: warnings[baseline ? 0 : 1] },
      evidence: { evidence_id: `e-${window}`, query_id: `q-${window}`, kind: 'metric', operator: 'catalog_population',
        operator_version: 1, dimension: time_dimension, window } };
  }
  return { execute, calls };
}
const byId = evidence => new Map(evidence.map(item => [item.evidence_id, item]));

test('count gaps and present low buckets separately across independent UTC windows', async () => {
  const { execute, calls } = replies(request, baselineRows, assessmentRows,
    [['BASELINE_WARNING'], ['BASELINE_WARNING', 'ASSESSMENT_WARNING']]);
  const { population, evidence, warnings, passed } = await checkPopulation(request, execute);
  assert.deepEqual(calls, [request.baseline_period, request.period].map(period => [period, ['day'], { population: true }]));
  assert.deepEqual(population, {
    baseline: { buckets: 4, missing_buckets: 1, low_buckets: 1, row_count: '16' },
    assessment: { buckets: 3, missing_buckets: 0, low_buckets: 1, row_count: '9' },
    evidence_ids: ['e-baseline', 'e-assessment'],
  });
  assert.deepEqual(warnings, ['BASELINE_WARNING', 'ASSESSMENT_WARNING', 'INSUFFICIENT_POPULATION']);
  assert.equal(passed, false);
  const checked = validatePopulation(population, request, byId(evidence));
  assert.deepEqual(checked, { population, passed });
  assert.notEqual(checked.population.baseline, population.baseline);
  assert.notEqual(checked.population.evidence_ids, population.evidence_ids);
});

test('check full month buckets and retain exact totals above a single BIGINT', async () => {
  const monthly = {
    baseline_period: span('2024-02-01', '2024-04-01'), period: span('2024-05-01', '2024-06-01'),
    population_gate: { ...request.population_gate, bucket: 'month', time_dimension: 'month' },
  };
  const upper = '9223372036854775807';
  const { execute } = replies(monthly, [['2024-02-01', upper], ['2024-03-01', upper]], [['2024-05-01', '4']]);
  const checked = await checkPopulation(monthly, execute);
  assert.equal(checked.passed, true);
  assert.equal(checked.population.baseline.row_count, '18446744073709551614');
  assert.deepEqual(checked.population.assessment, { buckets: 1, missing_buckets: 0, low_buckets: 0, row_count: '4' });
  assert.deepEqual(checked.warnings, []);
  assert.equal(validatePopulation(checked.population, monthly, byId(checked.evidence)).passed, true);
});

test('coverage warnings stop a gate even when the recorded counts all meet the floor', async () => {
  const before = [...baselineRows, ['2026-01-02', '4']].map(([day]) => [day, '4']);
  const after = assessmentRows.map(([day]) => [day, '10']);
  for (const warning of ['COVERAGE_UNKNOWN', 'OUTSIDE_COVERAGE', 'SNAPSHOT_BEFORE_ASSESSMENT_END']) {
    const { execute } = replies(request, before, after, [[], [warning]]);
    const checked = await checkPopulation(request, execute);
    assert.equal(checked.passed, false);
    assert.deepEqual(checked.warnings, [warning]);
    assert.equal(validatePopulation(checked.population, request, byId(checked.evidence)).passed, true);
  }
});

test('an empty period contributes only missing buckets', async () => {
  const singletonFloor = { ...request, population_gate: { ...request.population_gate, minimum_per_bucket: 1 } };
  const { execute } = replies(singletonFloor, [], assessmentRows, [['EMPTY_POPULATION'], []]);
  const result = await checkPopulation(singletonFloor, execute);
  assert.deepEqual(result.population.baseline, { buckets: 4, missing_buckets: 4, low_buckets: 0, row_count: '0' });
  assert.equal(result.population.assessment.low_buckets, 0);
  assert.deepEqual(result.warnings, ['EMPTY_POPULATION', 'INSUFFICIENT_POPULATION']);
  assert.equal(validatePopulation(result.population, singletonFloor, byId(result.evidence)).passed, false);
});

test('refuse duplicate dates, unscoped rows, malformed counts and incomplete query receipts', async () => {
  const badRows = [
    [baselineRows[0], baselineRows[0]], [['2026-01-05', '4']], [['2026-01-02T00:00:00Z', '4']],
    ...[null, 8, '0', '01', '-2', '2.0', '9223372036854775808'].map(value => [['2026-01-02', value]]),
  ];
  for (const rows of badRows) {
    const { execute, calls } = replies(request, rows, assessmentRows);
    await assert.rejects(checkPopulation(request, execute), { code: 'INVALID_RESULT' });
    assert.equal(calls.length, 1);
  }
  for (const altered of [{ exact: false }, { groups_evaluated: 4 }]) {
    const { execute } = replies(request, baselineRows, assessmentRows);
    await assert.rejects(checkPopulation(request, async (...args) => {
      const reply = await execute(...args);
      return { ...reply, result: { ...reply.result, ...altered } };
    }), { code: 'INVALID_RESULT' });
  }
});

test('check bucket-count feasibility and two distinct window and metric evidence records', async () => {
  const { execute } = replies(request, baselineRows, assessmentRows);
  const { population, evidence } = await checkPopulation(request, execute);
  for (const update of [
    { buckets: 5 }, { missing_buckets: 5 }, { missing_buckets: 3, low_buckets: 2 },
    { low_buckets: 0.5 }, { row_count: '8' }, { row_count: '18446744073709551618' }, { row_count: '016' },
  ]) {
    assert.throws(() => validatePopulation({ ...population, baseline: { ...population.baseline, ...update } }, request, byId(evidence)));
  }
  for (const changed of [{ kind: 'document' }, { operator: 'catalog_aggregate' }, { dimension: 'month' },
    { window: 'baseline' }, { query_id: evidence[0].query_id }, { evidence_id: 'another-record' }]) {
    const evidenceMap = byId(evidence);
    evidenceMap.set(evidence[1].evidence_id, { ...evidence[1], ...changed });
    assert.throws(() => validatePopulation(population, request, evidenceMap));
  }
  for (const evidence_ids of [population.evidence_ids.toReversed(), ['e-baseline', 'e-baseline'], ['e-baseline']]) {
    assert.throws(() => validatePopulation({ ...population, evidence_ids }, request, byId(evidence)));
  }
  assert.throws(() => validatePopulation(population, { ...request, population_gate: {
    ...request.population_gate, minimum_per_bucket: 1,
  } }, byId(evidence)));
});

test('refuse overlapping, unaligned or oversized calendar windows before reading', async () => {
  const neverRead = () => assert.fail('calendar validation should precede reads');
  await assert.rejects(checkPopulation({ ...request, period: span('2026-01-02', '2026-01-07') }, neverRead), { code: 'INVALID_REQUEST' });
  await assert.rejects(checkPopulation({ ...request, population_gate: { ...request.population_gate, bucket: 'month' } }, neverRead),
    { code: 'INVALID_REQUEST' });
  await assert.rejects(checkPopulation({ ...request, baseline_period: span('2022-01-01', '2023-07-01'),
    period: span('2024-01-01', '2025-07-01') }, neverRead), { code: 'LIMIT_EXCEEDED' });
});
