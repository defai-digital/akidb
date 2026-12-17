// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { registerDataset, startAnalysis } from 'akidb-a';
import { validateAnalysisSession } from '../src/analysis-contracts.mjs';
import { resultFingerprint } from '../src/analysis-fingerprint.mjs';
import { loadEngine, withDirect, withFixture } from './support/duckdb.mjs';

const required = type => ({ type, nullable: false });
const model = registerDataset({
  dataset: 'sales', version: 1, grain: ['workspace_id', 'id'], time_field: 'sold_on',
  columns: {
    workspace_id: required('VARCHAR'), id: required('BIGINT'), sold_on: required('DATE'), paid: required('BOOLEAN'),
    region: required('VARCHAR'), channel: required('VARCHAR'), amount: required('DECIMAL(24,2)'),
  },
  dimensions: {
    day: { column: 'sold_on', bucket: 'day', version: 1 }, region: { column: 'region', version: 1 },
    channel: { column: 'channel', version: 1 },
  },
  metrics: {
    orders: { aggregation: 'count', unit: 'orders', version: 1 },
    revenue: { aggregation: 'sum', column: 'amount', unit: 'USD', version: 1 },
  },
});

const span = (start, end_exclusive) => ({ start, end_exclusive });
const shared = { dataset: model.dataset, metric: 'revenue',
  baseline_period: span('2026-03-01', '2026-03-08'), period: span('2026-03-08', '2026-03-15') };
const diagnosis = { ...shared, goal: 'diagnose_change', allowed_dimensions: ['region', 'channel'],
  drill_down: true, budget: { top_k: 1 } };
const anomaly = { ...shared, goal: 'discover_anomaly', time_dimension: 'day' };
const gate = { metric: 'orders', time_dimension: 'day', minimum_per_bucket: 2 };
const periodCounts = { buckets: 7, missing_buckets: 0, low_buckets: 0, row_count: '21' };
const date = index => `2026-03-${String(index + 1).padStart(2, '0')}`;

const amounts = [4.5, 5, 5.5, 5.25, 4.75, 5, 5, 5, 15, 15, 15, 5, 5, 5];
const rows = amounts.flatMap((value, index) => [
  `('cedar', ${index * 3 + 1}, '${date(index)}', true, 'West', 'web', ${value})`,
  `('cedar', ${index * 3 + 2}, '${date(index)}', true, 'West', 'store', 1.00)`,
  `('cedar', ${index * 3 + 3}, '${date(index)}', true, 'East', 'store', 4.00)`,
]);
const seeded = `
CREATE TABLE sales(workspace_id VARCHAR COLLATE NOCASE, id BIGINT, sold_on DATE,
  paid BOOLEAN, region VARCHAR, channel VARCHAR, amount DECIMAL(24,2));
INSERT INTO sales VALUES ${rows.join(',\n')},
  ('CEDAR', 9001, '2026-03-08', true, 'foreign', 'other', 100000.00),
  ('cedar', 9002, '2026-03-08', false, 'unpaid', 'other', 200000.00),
  ('CEDAR', 9003, '2026-03-12', true, 'foreign', 'other', 300000.00),
  ('cedar', 9004, '2026-03-12', false, 'unpaid', 'other', 400000.00);
`;
const insufficient = seeded + `
  DELETE FROM sales WHERE id BETWEEN 23 AND 24;
  DELETE FROM sales WHERE id BETWEEN 34 AND 36;
`;

const direct = loadEngine();
const withSales = (fn, seed = seeded) => withFixture(direct, seed, path => withDirect(direct, path, fn));
const run = async (goal, host) => (await startAnalysis(model, goal, host)).result;

function owner(read, { population_gate = gate, amend = () => ({}) } = {}) {
  const authorized = [];
  const reads = [];
  const snapshot = { id: 'population-sales', observed_at: '2026-03-16T00:00:00Z', complete: true,
    coverage: span(shared.baseline_period.start, shared.period.end_exclusive) };
  const host = {
    ...(population_gate && { population_gate }),
    authorize(plan, _signal, operation) {
      const receipt = { metrics: plan.metrics, group: plan.group_by, filters: plan.filters ?? [],
        period: plan.period.start, operation };
      authorized.push(receipt);
      return {
        dataset: model, workspace_id: 'cedar', metrics: Object.keys(model.metrics), dimensions: Object.keys(model.dimensions),
        constraints: [{ column: 'paid', op: 'eq', value: 'true' }], snapshot,
        budget: { max_rows: 100, max_bytes: 65_536, timeout_ms: 5000 },
        ...amend(receipt, reads, snapshot),
        read(...args) {
          reads.push(receipt);
          return read(...args);
        },
      };
    },
  };
  return { host, reads, authorized };
}

const scopes = reads => reads.map(({ metrics, group }) => [metrics, group]);
const populationScopes = [[['orders'], ['day']], [['orders'], ['day']]];

function checkEvidence(result, remainingOps) {
  const { population, evidence, manifest } = result;
  const ids = evidence.map(record => record.evidence_id);
  assert.equal(new Set(ids).size, evidence.length);
  assert.equal(new Set(evidence.map(record => record.query_id)).size, evidence.length);
  assert.deepEqual(population.evidence_ids, ids.slice(0, 2));
  assert.deepEqual(evidence.slice(0, 2).map(record => [record.kind, record.operator, record.dimension, record.window]),
    [['metric', 'catalog_population', 'day', 'baseline'], ['metric', 'catalog_population', 'day', 'assessment']]);
  assert.deepEqual(evidence.slice(2).map(record => record.operator), remainingOps);
  assert.ok(manifest.operators.some(({ operator, version }) => operator === 'catalog_population' && version === 1));
  assert.ok(evidence.every(record => record.manifest_ref === manifest.manifest_id && /^[a-f0-9]{64}$/.test(record.query_fingerprint)));
  return ids.slice(2);
}

test('the authorized population checks precede nested diagnosis and keep its evidence separate', async () => {
  await withSales(async read => {
    const { host, reads, authorized } = owner(read);
    const { status, result, request, budget_usage } = await run(diagnosis, host);
    assert.equal(status, 'completed');
    assert.equal(result.outcome, 'verified');
    assert.deepEqual(request.population_gate, { ...gate, bucket: 'day', metric_version: 1 });
    assert.deepEqual([result.population.baseline, result.population.assessment], [periodCounts, periodCounts]);
    assert.deepEqual(scopes(reads), [...populationScopes, ...[[], [], ['region'], ['region'], ['channel'], ['channel']]
      .map(group => [['revenue'], group])]);
    assert.equal(new Set(reads).size, 8);
    assert.ok(reads.every(receipt => authorized.includes(receipt)));
    assert.deepEqual(reads.slice(0, 2).map(receipt => receipt.filters), [[], []]);
    assert.deepEqual(reads.slice(0, 2).map(({ operation, period }) => [operation, period]),
      [['analyze', diagnosis.baseline_period.start], ['analyze', diagnosis.period.start]]);
    assert.deepEqual(reads.slice(-2).map(receipt => receipt.filters), Array(2).fill([{ dimension: 'region', op: 'eq', value: 'West' }]));
    assert.equal(budget_usage.queries, 8);
    assert.equal(budget_usage.depth, 2);
    assert.deepEqual(result.claims.map(({ group, delta }) => [group, delta]), [
      [{}, '30.00'], [{ region: 'West' }, '30.00'], [{ region: 'West', channel: 'web' }, '30.00'],
    ]);
    const metricIds = checkEvidence(result, Array(6).fill('catalog_aggregate'));
    assert.deepEqual(result.claims.map(claim => claim.evidence_ids), [metricIds.slice(0, 2), metricIds.slice(0, 4), metricIds]);
    assert.ok(result.remainders.every(claim => claim.evidence_ids.every(id => metricIds.includes(id))));
  });
});

test('a passing gate does not replace the independent authorized anomaly queries', async () => {
  await withSales(async read => {
    const { host, reads } = owner(read);
    const { session_id, status, result, budget_usage, request } = await run(anomaly, host);
    assert.equal(status, 'completed');
    assert.equal(result.outcome, 'verified');
    assert.equal(budget_usage.queries, 4);
    assert.deepEqual(scopes(reads), [...populationScopes, [['revenue'], ['day']], [['revenue'], ['day']]]);
    assert.deepEqual([result.population.baseline, result.population.assessment], [periodCounts, periodCounts]);
    const metricIds = checkEvidence(result, ['catalog_aggregate', 'catalog_aggregate']);
    assert.deepEqual(result.series.evidence_ids, metricIds);
    assert.deepEqual(result.series.anomalies.map(({ period, observed, direction }) => [period, observed, direction]), [
      ['2026-03-09', '20.00', 'up'], ['2026-03-10', '20.00', 'up'], ['2026-03-11', '20.00', 'up'],
    ]);
    assert.deepEqual(result.series.changes, [{ start: '2026-03-09', confirmed_at: '2026-03-11', direction: 'up' }]);
    const changed = structuredClone(result);
    changed.warnings.push('NO_FINDINGS');
    changed.manifest.result_fingerprint = resultFingerprint(request, changed);
    assert.throws(() => validateAnalysisSession({ session_id, status, budget_usage, result: changed }, request),
      { code: 'INVALID_RESULT' });

    const inflated = structuredClone(result);
    inflated.population.assessment.row_count = '22';
    inflated.manifest.result_fingerprint = resultFingerprint(request, inflated);
    assert.throws(() => validateAnalysisSession({ session_id, status, budget_usage, result: inflated }, request),
      { code: 'INVALID_RESULT' });
  });
});

test('diagnosis may compare nonadjacent windows at the exact population floor', async () => {
  await withSales(async read => {
    const { host } = owner(read, { population_gate: { ...gate, minimum_per_bucket: 3 } });
    const result = await run({ ...diagnosis, baseline_period: span('2026-03-01', '2026-03-06') }, host);
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.result.population.baseline, { buckets: 5, missing_buckets: 0, low_buckets: 0, row_count: '15' });
    assert.deepEqual(result.result.population.assessment, periodCounts);
    assert.equal(result.result.claims[0].delta, '50.00');
  });
});

test('known low and missing buckets block both goals while calls without a gate retain their behavior', async () => {
  await withSales(async read => {
    for (const goal of [diagnosis, anomaly]) {
      const { host, reads } = owner(read);
      const { status, result, budget_usage, session_id, request } = await run(goal, host);
      assert.equal(status, 'completed');
      assert.equal(result.outcome, 'insufficient_data');
      assert.ok(result.warnings.includes('INSUFFICIENT_POPULATION'));
      assert.deepEqual(result.population.baseline, periodCounts);
      assert.deepEqual(result.population.assessment, { buckets: 7, missing_buckets: 1, low_buckets: 1, row_count: '16' });
      assert.deepEqual(result.claims, []);
      assert.equal(result.series, undefined);
      assert.equal(budget_usage.queries, 2);
      assert.deepEqual(scopes(reads), populationScopes);
      checkEvidence(result, []);
      if (goal === anomaly) {
        const changed = structuredClone(result);
        changed.warnings.push('NO_FINDINGS');
        changed.manifest.result_fingerprint = resultFingerprint(request, changed);
        assert.throws(() => validateAnalysisSession({ session_id, status, budget_usage, result: changed }, request),
          { code: 'INVALID_RESULT' });
      }

      const ordinary = owner(read, { population_gate: null });
      const prior = await run(goal, ordinary.host);
      assert.equal(prior.result.outcome, goal === diagnosis ? 'verified' : 'partial');
      assert.equal(prior.result.population, undefined);
      assert.equal(prior.request.population_gate, undefined);
      assert.ok(prior.result.evidence.every(item => item.operator === 'catalog_aggregate'));
      assert.ok(ordinary.reads.every(receipt => receipt.metrics[0] === 'revenue'));
    }
  }, insufficient);
});

test('the four-query gate minimum is reserved before SQL and remaining queries bound diagnosis', async () => {
  await withSales(async read => {
    for (const goal of [diagnosis, anomaly]) {
      const { host, reads } = owner(read);
      const limited = { ...goal, budget: { ...goal.budget, max_queries: 3 } };
      const failure = await run(limited, host).catch(error => ({ error: error.code }));
      assert.equal(failure.error, 'LIMIT_EXCEEDED');
      assert.equal(failure.budget_usage?.queries ?? 0, 0);
      assert.equal(reads.length, 0);
      assert.equal(failure.result, undefined);
    }
    const limited = owner(read);
    const { status, result, budget_usage } = await run({ ...diagnosis, budget: { top_k: 1, max_queries: 4 } }, limited.host);
    assert.equal(status, 'partial');
    assert.equal(budget_usage.queries, 4);
    assert.equal(budget_usage.depth, 1);
    assert.deepEqual(result.claims.map(claim => claim.group), [{}]);
    assert.ok(result.warnings.includes('QUERY_BUDGET_LIMIT'));
    checkEvidence(result, ['catalog_aggregate', 'catalog_aggregate']);
  });
});

test('an untrusted goal cannot supply the population gate and absent coverage prevents reads', async () => {
  await withSales(async read => {
    const ordinary = owner(read, { population_gate: null });
    await assert.rejects(startAnalysis(model, { ...diagnosis, population_gate: gate }, ordinary.host), { code: 'INVALID_REQUEST' });
    assert.equal(ordinary.authorized.length, 0);
    const stale = owner(read, { amend: (_plan, _reads, snapshot) =>
      ({ snapshot: { ...snapshot, observed_at: '2026-03-14T23:59:59.999999Z' } }) });
    const withheld = await run(anomaly, stale.host);
    assert.equal(withheld.result.outcome, 'insufficient_data');
    assert.deepEqual(withheld.result.warnings, ['SNAPSHOT_BEFORE_ASSESSMENT_END']);
    assert.deepEqual(stale.reads, []);
    for (const change of [{ metric: 'revenue' }, { time_dimension: 'region' }, { minimum_per_bucket: 0 }]) {
      const invalid = owner(read, { population_gate: { ...gate, ...change } });
      await assert.rejects(startAnalysis(model, diagnosis, invalid.host), { code: 'ACCESS_DENIED' });
      assert.equal(invalid.reads.length, 0);
    }
    for (const coverage of [undefined, span('2026-03-02', '2026-03-15')]) {
      const { host, reads } = owner(read, { amend: (_receipt, _reads, snapshot) => ({
        snapshot: { ...snapshot, coverage },
      }) });
      const { status, result } = await run(diagnosis, host);
      assert.equal(status, 'completed');
      assert.equal(result.outcome, 'insufficient_data');
      assert.ok(result.warnings.includes(coverage ? 'OUTSIDE_COVERAGE' : 'COVERAGE_UNKNOWN'));
      assert.equal(result.population, undefined);
      assert.deepEqual(result.claims, []);
      assert.deepEqual(result.evidence, []);
      assert.equal(reads.length, 0);
    }
  });
});

test('revoked population permission or mixed snapshots stop before the affected read and suppress claims', async () => {
  await withSales(async read => {
    const scenarios = [
      { maxReads: 1, expected: 'ACCESS_DENIED', amend: () => ({ metrics: ['revenue'] }) },
      { maxReads: 1, expected: 'INVALID_SOURCE', amend: snapshot => ({ snapshot: { ...snapshot, id: 'later-population' } }) },
      { maxReads: 2, expected: 'INVALID_SOURCE', amend: snapshot => ({ snapshot: { ...snapshot, id: 'later-analysis' } }) },
    ];
    for (const { maxReads, expected, amend } of scenarios) {
      const { host, authorized, reads } = owner(read, { amend: (_receipt, completed, snapshot) =>
        completed.length === maxReads ? amend(snapshot) : {} });
      const { status, error, result } = await run(diagnosis, host);
      assert.equal(status, 'failed');
      assert.equal(error, expected);
      assert.equal(result, undefined);
      assert.equal(reads.length, maxReads);
      assert.ok(authorized.length > reads.length);
    }
  });
});

test('session verification rejects impossible counts and substituted or reordered population evidence', async () => {
  await withSales(async read => {
    const { host } = owner(read);
    const { session_id, request, status, budget_usage, result } = await run(diagnosis, host);
    assert.equal(status, 'completed');
    for (const mutate of [
      value => { value.population.evidence_ids.reverse(); },
      value => { value.population.evidence_ids[1] = value.claims[0].evidence_ids[1]; },
      value => { value.evidence[0].operator = 'catalog_aggregate'; },
      value => { value.evidence[0].dimension = 'region'; },
      value => { value.population.baseline.row_count = '13'; },
      value => { value.population.baseline.missing_buckets = 1; },
      value => { value.claims[0].evidence_ids[0] = value.population.evidence_ids[0]; },
      value => { delete value.population; },
    ]) {
      const changed = structuredClone(result);
      mutate(changed);
      assert.throws(() => validateAnalysisSession({ session_id, status, budget_usage, result: changed }, request), { code: 'INVALID_RESULT' });
    }
  });
});
