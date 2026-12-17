// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { registerDataset, startAnalysis } from 'akidb-a';
import { validateAnalysisSession } from '../src/analysis-contracts.mjs';
import { claimGraph, resultFingerprint } from '../src/analysis-fingerprint.mjs';
import { loadEngine, withDirect, withFixture, withOwner } from './support/duckdb.mjs';

const required = type => ({ type, nullable: false });
const model = registerDataset({
  dataset: 'sales', version: 1, grain: ['workspace_id', 'id'], time_field: 'sold_on',
  columns: { workspace_id: required('VARCHAR'), id: required('BIGINT'), sold_on: required('DATE'),
    paid: required('BOOLEAN'), region: { type: 'VARCHAR', nullable: true }, channel: required('VARCHAR') },
  dimensions: {
    day: { column: 'sold_on', bucket: 'day', version: 1 }, month: { column: 'sold_on', bucket: 'month', version: 1 },
    region: { column: 'region', version: 1 }, channel: { column: 'channel', version: 1 },
  },
  metrics: {
    orders: { aggregation: 'count', unit: 'orders', version: 1 },
    paid_orders: { aggregation: 'count', unit: 'orders', version: 1,
      filter: { column: 'paid', op: 'eq', value: 'true' } },
  },
});
const seed = `
CREATE TABLE sales(workspace_id VARCHAR COLLATE NOCASE, id BIGINT, sold_on DATE, paid BOOLEAN,
  region VARCHAR, channel VARCHAR);
INSERT INTO sales VALUES
  ('cedar', 1, '2026-01-01', true,  'Alpha sensitive', 'web'),
  ('cedar', 2, '2026-01-01', true,  'Alpha sensitive', 'web'),
  ('cedar', 3, '2026-01-03', true,  'Beta sensitive', 'store'),
  ('cedar', 4, '2026-01-03', true,  NULL, 'store'),
  ('cedar', 5, '2026-01-04', true,  'Alpha sensitive', 'web'),
  ('cedar', 6, '2026-01-04', true,  'Gamma sensitive', 'web'),
  ('cedar', 7, '2026-01-04', true,  'Gamma sensitive', 'web'),
  ('cedar', 8, '2026-01-06', true,  NULL, 'store'),
  ('cedar', 9, '2026-01-06', true,  NULL, 'store'),
  ('cedar', 10,'2026-01-06', true,  NULL, 'store'),
  ('cedar', 11,'2026-01-02', false, 'Excluded void', 'store'),
  ('CEDAR', 12,'2026-01-05', true,  'Foreign workspace', 'store'),
  ('cedar', 13,'2026-01-07', true,  'Past period', 'store');
`;

const span = (start, end_exclusive) => ({ start, end_exclusive });
const goal = {
  goal: 'profile_quality', dataset: model.dataset, metric: 'orders', time_dimension: 'day',
  baseline_period: span('2026-01-01', '2026-01-04'), period: span('2026-01-04', '2026-01-07'),
  allowed_dimensions: ['region', 'channel'],
};
function owner(read, request, overrides = {}, analysis_budget) {
  return {
    authorize: () => ({
      dataset: model, read, workspace_id: 'cedar', metrics: Object.keys(model.metrics),
      dimensions: Object.keys(model.dimensions), profiles: ['region', 'channel'],
      snapshot: {
        id: 'quality-sales', observed_at: '2026-03-01T00:00:01Z', complete: true,
        coverage: span(request.baseline_period.start, request.period.end_exclusive),
      },
      constraints: [{ column: 'paid', op: 'eq', value: 'true' }],
      budget: { max_rows: 100, max_bytes: 65_536, timeout_ms: 5000 }, ...overrides,
    }),
    ...(analysis_budget && { analysis_budget }),
  };
}

const direct = loadEngine();
const routes = [['DuckDB', direct, withDirect]];
if (process.env.AX_BI_ROOT) routes.push(['AX BI chart-v1', loadEngine(true), withOwner]);
const withSales = (fn, sql = seed, engine = direct, connect = withDirect) =>
  withFixture(engine, sql, file => connect(engine, file, fn));
const run = async (request, host) => (await startAnalysis(model, request, host)).result;
const shape = ({ evidence_ids, ...value }) => value;
const shiftedRegion = {
  dimension: 'region',
  baseline: { row_count: '4', missing: '1', distinct: '2' },
  assessment: { row_count: '6', missing: '3', distinct: '2' },
  distribution_shift: { method: 'total_variation', numerator: '7', denominator: '12' },
};
const sameChannel = {
  dimension: 'channel',
  baseline: { row_count: '4', missing: '0', distinct: '2' },
  assessment: { row_count: '6', missing: '0', distinct: '2' },
  distribution_shift: { method: 'total_variation', numerator: '0', denominator: '1' },
};

for (const [route, engine, connect] of routes) {
  test(route + ' publishes exact population, missingness, cardinality and distribution differences', async () => {
    await withSales(async read => {
      const counts = { analyze: 0, profile: 0 };
      const grant = owner(read, goal).authorize();
      const counted = {
        authorize(_plan, _signal, operation) {
          return { ...grant, read(...args) { counts[operation]++; return read(...args); } };
        },
      };
      const session = await run(goal, counted);
      assert.equal(session.status, 'completed');
      assert.deepEqual(counts, { analyze: 2, profile: 4 });
      assert.equal(session.budget_usage.queries, 6);
      const { quality, evidence, claims, warnings } = session.result;
      assert.equal(session.result.outcome, 'verified');
      assert.equal(session.result.manifest.source.snapshot_id, 'quality-sales');
      assert.deepEqual(claims, []);
      assert.ok(warnings.includes('MISSING_BUCKETS'));
      assert.ok(warnings.includes('MISSING_DIMENSION_VALUES'));
      assert.deepEqual([quality.time_dimension, quality.bucket], ['day', 'day']);
      assert.deepEqual(quality.baseline, { buckets: 3, missing_buckets: 1, row_count: '4' });
      assert.deepEqual(quality.assessment, { buckets: 3, missing_buckets: 1, row_count: '6' });
      // Region probabilities: (2/4, 1/4, 0, 1/4) vs (1/6, 0, 2/6, 3/6).
      // Their L1 distance is 7/6, so total variation is 7/12.
      assert.deepEqual(quality.dimensions.map(shape), [shiftedRegion, sameChannel]);
      const byId = new Map(evidence.map(item => [item.evidence_id, item]));
      assert.equal(byId.size, 6);
      for (const [ids, operator] of [[quality.evidence_ids, 'catalog_aggregate'],
        ...quality.dimensions.map(dim => [dim.evidence_ids, 'catalog_profile'])]) {
        assert.equal(new Set(ids).size, 2);
        for (const id of ids) {
          assert.equal(byId.get(id)?.operator, operator);
          assert.equal(byId.get(id)?.manifest_ref, session.result.manifest.manifest_id);
        }
      }
      assert.ok(Object.isFrozen(quality.dimensions));
      assert.doesNotMatch(JSON.stringify(session), /sensitive|Excluded void|Foreign workspace|Past period|\bSELECT\b|constraints/);
    }, seed, engine, connect);
  });
}

test('calendar-month populations use whole UTC buckets', async () => {
  const monthly = { ...goal, time_dimension: 'month', baseline_period: span('2026-01-01', '2026-02-01'),
    period: span('2026-02-01', '2026-03-01') };
  const source = seed + "UPDATE sales SET sold_on = sold_on + INTERVAL '1 month' WHERE sold_on >= DATE '2026-01-04';" +
    'DELETE FROM sales WHERE id = 13;';
  await withSales(async read => {
    const { result } = await run(monthly, owner(read, monthly));
    assert.equal(result.outcome, 'verified');
    assert.equal(result.quality.bucket, 'month');
    assert.deepEqual(result.quality.baseline, { buckets: 1, missing_buckets: 0, row_count: '4' });
    assert.deepEqual(result.quality.assessment, { buckets: 1, missing_buckets: 0, row_count: '6' });
    assert.deepEqual(result.quality.dimensions.map(shape), [shiftedRegion, sameChannel]);
  }, source);
});

test('published profiles require attainable distances, valid populations and correctly scoped evidence', async () => {
  await withSales(async read => {
    const { session_id, status, budget_usage, result, request } = await run(goal, owner(read, goal));
    const verified = { session_id, status, budget_usage, result };
    for (const mutate of [
      report => { report.evidence_ids.reverse(); },
      report => { [report.dimensions[0].evidence_ids, report.dimensions[1].evidence_ids] =
        [report.dimensions[1].evidence_ids, report.dimensions[0].evidence_ids]; },
      report => { report.dimensions[0].distribution_shift.numerator = '14';
        report.dimensions[0].distribution_shift.denominator = '24'; },
      report => { report.dimensions[0].distribution_shift.denominator = '24'; },
      report => { report.dimensions[0].assessment.distinct = '4'; },
      report => { report.dimensions[0].baseline.row_count = '5'; },
      report => { report.assessment.missing_buckets = 3; },
      report => { report.dimensions.pop(); },
    ]) {
      const changed = structuredClone(verified);
      mutate(changed.result.quality);
      assert.throws(() => validateAnalysisSession(changed, request), { code: 'INVALID_RESULT' });
    }
  });
});

test('quality publication requires the distance computed from the authorized profiles', async () => {
  await withSales(async read => {
    const { request, schema_version, ...record } = await run(goal, owner(read, goal));
    assert.equal(record.status, 'completed');
    assert.deepEqual(validateAnalysisSession(structuredClone(record), request).result, record.result);
    const draft = structuredClone(record);
    const shift = draft.result.quality.dimensions[0].distribution_shift;
    assert.deepEqual([shift.numerator, shift.denominator], ['7', '12']);
    Object.assign(shift, { numerator: '1', denominator: '2' });
    draft.result.claim_graph = claimGraph(draft.result);
    draft.result.manifest.result_fingerprint = resultFingerprint(request, draft.result);
    assert.throws(() => validateAnalysisSession(draft, request), { code: 'INVALID_RESULT' });
  });
});

test('a full-coverage empty window supplies counts without pretending the distribution is comparable', async () => {
  const emptied = seed + "DELETE FROM sales WHERE sold_on < DATE '2026-01-04';";
  await withSales(async read => {
    let reads = 0;
    const session = await run(goal, owner((...args) => { reads++; return read(...args); }, goal));
    const { quality } = session.result;
    assert.equal(session.result.outcome, 'insufficient_data');
    assert.ok(session.result.warnings.includes('EMPTY_BASELINE'));
    assert.deepEqual(quality.baseline, { buckets: 3, missing_buckets: 3, row_count: '0' });
    assert.equal(quality.assessment.row_count, '6');
    assert.deepEqual(quality.dimensions, []);
    assert.equal(reads, 2);
  }, emptied);
});

test('apply row caps per dimension and leave extra query budget unused when no pair fits', async () => {
  // The baseline region profile fits two groups. Only the assessment exceeds the cap.
  const baselineFits = seed + "UPDATE sales SET region = 'Alpha sensitive' WHERE id = 4;";
  await withSales(async read => {
    const rowLimited = await run(goal, owner(read, goal, {
      budget: { max_rows: 2, max_bytes: 65_536, timeout_ms: 5000 },
    }));
    assert.equal(rowLimited.status, 'partial');
    assert.ok(rowLimited.result.warnings.includes('DIMENSION_PROFILE_LIMIT'));
    assert.deepEqual(rowLimited.result.quality.dimensions.map(shape), [sameChannel]);
    assert.equal(rowLimited.result.evidence.length, 4);
    assert.equal(rowLimited.budget_usage.queries, 6);

    let reads = 0;
    const counted = (...args) => { reads++; return read(...args); };
    const capped = await run(goal, owner(counted, goal, {}, { max_queries: 3 }));
    assert.equal(capped.status, 'partial');
    assert.ok(capped.result.warnings.includes('QUERY_BUDGET_LIMIT'));
    assert.deepEqual(capped.result.quality.dimensions, []);
    assert.equal(capped.budget_usage.queries, 2);
    assert.equal(reads, 2);
  }, baselineFits);
});

test('unsupported populations and missing time coverage stop before SQL', async () => {
  const never = () => assert.fail('quality requested an unqualified SQL read');
  const { snapshot } = owner(never, goal).authorize();
  const { coverage, ...unknown } = snapshot;
  const cases = [
    [{ ...goal, metric: 'paid_orders' }, snapshot, 'UNSUPPORTED_POPULATION_METRIC'],
    [goal, unknown, 'COVERAGE_UNKNOWN'],
    [goal, { ...snapshot, coverage: { ...coverage, start: '2026-01-02' } }, 'OUTSIDE_COVERAGE'],
    [goal, { ...snapshot, observed_at: '2026-01-06T23:59:59Z' }, 'SNAPSHOT_BEFORE_ASSESSMENT_END'],
  ];
  for (const [request, version, warning] of cases) {
    const session = await run(request, owner(never, goal, { snapshot: version }));
    assert.equal(session.result.outcome, 'insufficient_data');
    assert.ok(session.result.warnings.includes(warning));
    assert.equal(session.result.quality, undefined);
    assert.deepEqual(session.result.claims, []);
  }
});

test('reject unsupported periods, raw observations and insufficient profile permissions', async () => {
  const never = () => assert.fail('invalid request reached SQL');
  const valid = owner(never, goal);
  for (const request of [
    { ...goal, period: span('2026-01-05', '2026-01-07') },
    { ...goal, time_dimension: 'month' },
    { ...goal, observations: [] },
  ]) {
    await assert.rejects(startAnalysis(model, request, valid), { code: 'INVALID_REQUEST' });
  }
  await assert.rejects(startAnalysis(model, { ...goal, allowed_dimensions: ['day'] }, valid),
    { code: 'INVALID_REQUEST' });
  const denied = owner(never, goal, { profiles: ['channel'] });
  await assert.rejects(startAnalysis(model, goal, denied), { code: 'ACCESS_DENIED' });
  const tooMany = { ...goal, baseline_period: span('2020-01-01', goal.period.start) };
  await assert.rejects(startAnalysis(model, tooMany, valid), { code: 'LIMIT_EXCEEDED' });
});

test('reject duplicate fact grain before publishing quality counts', async () => {
  await withSales(async read => {
    const session = await run(goal, owner(read, goal));
    assert.equal(session.status, 'failed');
    assert.equal(session.error, 'INVALID_GRAIN');
    assert.equal(session.result, undefined);
  }, seed + 'INSERT INTO sales SELECT * FROM sales WHERE id = 1;');
});

test('independent calendar populations catch an otherwise internally consistent profile mismatch', async () => {
  await withSales(async read => {
    let changed = false;
    const inconsistent = async (...args) => {
      const rows = await read(...args);
      if (!rows.some(row => row.value === 'Alpha sensitive')) return rows;
      changed = true;
      return rows.map(row => ({ ...row, population_size: row.population_size + 1n,
        frequency: row.value === 'Alpha sensitive' ? row.frequency + 1n : row.frequency }));
    };
    const session = await run(goal, owner(inconsistent, goal));
    assert.equal(changed, true);
    assert.equal(session.status, 'failed');
    assert.equal(session.error, 'INCOMPLETE_SOURCE');
    assert.equal(session.result, undefined);
  });
});

test('a calendar population cannot include an out-of-window bucket', async () => {
  await withSales(async read => {
    let changed = false;
    const inconsistent = async (...args) => (await read(...args)).map(row => {
      if (row.d0 !== '2026-01-01') return row;
      changed = true;
      return { ...row, d0: '2025-12-31' };
    });
    const session = await run(goal, owner(inconsistent, goal));
    assert.equal(changed, true);
    assert.equal(session.status, 'failed');
    assert.equal(session.error, 'INVALID_RESULT');
    assert.equal(session.result, undefined);
  });
});

test('a fresh profile grant can revoke access after the calendar counts', async () => {
  await withSales(async read => {
    let reads = 0;
    const grant = owner((...args) => { reads++; return read(...args); }, goal).authorize();
    const revoked = {
      authorize: (_plan, _signal, operation) => operation === 'profile' ? { ...grant, profiles: ['channel'] } : grant,
    };
    const session = await run(goal, revoked);
    assert.equal(reads, 2);
    assert.equal(session.status, 'failed');
    assert.equal(session.error, 'ACCESS_DENIED');
    assert.equal(session.result, undefined);
  });
});
