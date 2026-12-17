// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { getAnalysisEvidence, registerDataset, replayAnalysis, startAnalysis } from 'akidb-a';
import { validateAnalysisRequest, validateAnalysisSession } from '../src/analysis-contracts.mjs';
import { claimGraph, resultFingerprint } from '../src/analysis-fingerprint.mjs';
import { loadEngine, withDirect, withFixture, withOwner } from './support/duckdb.mjs';

const required = type => ({ type, nullable: false });
const model = registerDataset({
  dataset: 'sales', version: 1, grain: ['workspace_id', 'id'], time_field: 'sold_on',
  columns: {
    workspace_id: required('VARCHAR'), id: required('BIGINT'), sold_on: required('DATE'), paid: required('BOOLEAN'),
    region: required('VARCHAR'), received_on: required('DATE'), amount: { type: 'DECIMAL(24,2)', nullable: true },
  },
  dimensions: {
    day: { column: 'sold_on', bucket: 'day', version: 1 }, month: { column: 'sold_on', bucket: 'month', version: 1 },
    week: { column: 'sold_on', bucket: 'week', version: 1 }, raw_date: { column: 'sold_on', version: 1 },
    delivery_day: { column: 'received_on', bucket: 'day', version: 1 }, region: { column: 'region', version: 1 },
  },
  metrics: {
    revenue: { aggregation: 'sum', column: 'amount', unit: 'USD', version: 1 },
    orders: { aggregation: 'count', unit: 'orders', version: 1 },
  },
});

const span = (start, end_exclusive) => ({ start, end_exclusive });
const daily = {
  goal: 'discover_anomaly', dataset: model.dataset, metric: 'revenue', time_dimension: 'day',
  baseline_period: span('2026-01-01', '2026-01-08'), period: span('2026-01-08', '2026-01-17'),
};
const dailyBaseline = ['9.75', '10.00', '10.25', '10.50', '9.50', null, '10.00'];
const dailyAssessment = ['10.00', '20.50', '20.75', '21.00', null, '10.00', '30.25', '10.00', '10.00'];

const monthly = {
  ...daily, time_dimension: 'month', season_length: 2,
  baseline_period: span('2025-01-01', '2025-12-01'), period: span('2025-12-01', '2026-07-01'),
};
const monthlyBaseline = ['1.00', '100.00', '2.00', '101.00', '3.00', '102.00', '4.00', '103.00', '5.00', '104.00', '6.00'];
const monthlyAssessment = ['102.00', '103.00', null, '3.00', '102.00', '6.00', '200.00'];

function dateOf(request, index) {
  const start = new Date(request.baseline_period.start + 'T00:00:00Z');
  if (request.time_dimension === 'month') {
    start.setUTCMonth(start.getUTCMonth() + index, 15);
  } else {
    start.setUTCDate(start.getUTCDate() + index);
  }
  return start.toISOString().slice(0, 10);
}

function fixture(request, baseline, assessment) {
  const dates = [...baseline, ...assessment].flatMap((value, index) => {
    if (value === null) return [];
    const date = dateOf(request, index);
    return [`('cedar', ${index + 1}, '${date}', true, 'East', '${date}', ${value})`];
  });
  // A different workspace and an excluded row must not alter the first assessment bucket.
  const excluded = [
    `('CEDAR', 9998, '${request.period.start}', true, 'Hidden', '${request.period.start}', 100000.00)`,
    `('cedar', 9999, '${request.period.start}', false, 'Hidden', '${request.period.start}', 100000.00)`,
  ];
  return `
CREATE TABLE sales(workspace_id VARCHAR COLLATE NOCASE, id BIGINT, sold_on DATE,
  paid BOOLEAN, region VARCHAR, received_on DATE, amount DECIMAL(24,2));
INSERT INTO sales VALUES ${[...dates, ...excluded].join(',\n')};
`;
}

function owner(read, request, overrides = {}, analysis_budget) {
  return {
    authorize: () => ({
      dataset: model, read, workspace_id: 'cedar', metrics: Object.keys(model.metrics), dimensions: ['day', 'month'],
      profiles: [], constraints: [{ column: 'paid', op: 'eq', value: 'true' }],
      snapshot: {
        id: 'sales-anomaly', observed_at: '2026-07-01T00:00:01Z', complete: true,
        coverage: span(request.baseline_period.start, request.period.end_exclusive),
      },
      budget: { max_rows: 100, max_bytes: 65_536, timeout_ms: 5000 }, ...overrides,
    }),
    ...(analysis_budget && { analysis_budget }),
  };
}

const direct = loadEngine();
const routes = [['DuckDB', direct, withDirect]];
if (process.env.AX_BI_ROOT) routes.push(['AX BI chart-v1', loadEngine(true), withOwner]);

const withData = (request, baseline, assessment, fn, engine = direct, connect = withDirect) =>
  withFixture(engine, fixture(request, baseline, assessment), file => connect(engine, file, fn));
const withDaily = (fn, engine, connect) => withData(daily, dailyBaseline, dailyAssessment, fn, engine, connect);
const run = async (request, host) => (await startAnalysis(model, request, host)).result;
const points = series => series.anomalies.map(item => [item.period, item.observed, item.direction]).toSorted();

for (const [route, engine, connect] of routes) {
  test(route + ' detects an isolated spike and a sustained shift with gaps and exact decimal text', async () => {
    await withDaily(async read => {
      const handle = await startAnalysis(model, daily, owner(read, daily));
      const session = await handle.result;
      const result = session.result;
      const { series } = result;
      assert.equal(handle.id, session.session_id);
      assert.equal(handle.getStatus().status, 'partial');
      assert.equal(session.status, 'partial');
      assert.equal(result.outcome, 'partial');
      assert.equal(result.manifest.source.snapshot_id, 'sales-anomaly');
      assert.deepEqual(result.claims, []);
      assert.ok(result.warnings.includes('MISSING_OBSERVATIONS'));
      assert.deepEqual([series.time_dimension, series.bucket, series.season_length], ['day', 'day', 1]);
      assert.deepEqual([series.baseline_buckets, series.baseline_missing, series.assessment_buckets,
        series.assessment_missing, series.assessed], [7, 1, 9, 1, 8]);
      assert.deepEqual(points(series), [
        ['2026-01-09', '20.50', 'up'], ['2026-01-10', '20.75', 'up'],
        ['2026-01-11', '21.00', 'up'], ['2026-01-14', '30.25', 'up'],
      ]);
      const spike = series.anomalies.find(item => item.period === '2026-01-14');
      assert.deepEqual([spike.phase_samples, spike.baseline_median, spike.baseline_mad], [6, 10, 0.25]);
      assert.ok(Math.abs(spike.score - 0.6744897501960817 * 20.25 / 0.25) < 1e-12);
      assert.deepEqual(series.changes, [{ start: '2026-01-09', confirmed_at: '2026-01-11', direction: 'up' }]);
      assert.equal(series.evidence_ids.length, 2);
      const evidence = new Map(result.evidence.map(item => [item.evidence_id, item]));
      for (const id of series.evidence_ids) {
        assert.equal(evidence.get(id)?.kind, 'metric');
        assert.equal(evidence.get(id)?.manifest_ref, result.manifest.manifest_id);
        assert.match(evidence.get(id)?.query_fingerprint, /^[0-9a-f]{64}$/);
      }
      assert.ok(Object.isFrozen(series.anomalies));
      assert.doesNotMatch(JSON.stringify(session), /\bSELECT\b|workspace_id|constraints|\bpaid\b/);
    }, engine, connect);
  });

  test(route + ' estimates a monthly seasonal slope across a gap and an isolated spike', async () => {
    const request = { ...monthly, baseline_period: span('2024-07-01', '2025-06-01'),
      period: span('2025-06-01', '2026-06-01') };
    const assessment = Array.from({ length: 12 }, (_, index) => {
      if (index === 3 || index === 8) return null;
      const level = (monthlyBaseline.length + index) % 2 ? 100 : 1;
      return (level + index * 2.25 + (index === 6 ? 500 : 0)).toFixed(2);
    });
    await withData(request, monthlyBaseline, assessment, async read => {
      const session = await run(request, owner(read, request));
      assert.equal(session.status, 'partial');
      assert.deepEqual(session.result.claims, []);
      assert.deepEqual(session.result.series.trend, {
        method: 'seasonal_theil_sen', slope_per_bucket: 2.25, direction: 'up', observations: 10,
        pairs: 20, phases: 2, phase_observations: [5, 5], first_period: '2025-06-01', last_period: '2026-05-01',
      });
      assert.ok(Object.isFrozen(session.result.series.trend));
      assert.ok(Object.isFrozen(session.result.series.trend.phase_observations));
      const { request: resolved, schema_version, ...record } = session;
      for (const invalid of [
        { pairs: 19 }, { observations: 9 }, { phases: 1 }, { phase_observations: [4, 6] },
        { direction: 'down' }, { first_period: '2025-11-01' }, { last_period: '2026-06-01' },
      ]) {
        const changed = structuredClone(record);
        Object.assign(changed.result.series.trend, invalid);
        assert.throws(() => validateAnalysisSession(changed, resolved), { code: 'INVALID_RESULT' });
      }
    }, engine, connect);
  });
}

test('calendar months preserve seasonal phase across an odd baseline and a missing month', async () => {
  await withData(monthly, monthlyBaseline, monthlyAssessment, async read => {
    const { result } = await run(monthly, owner(read, monthly));
    const { series } = result;
    assert.deepEqual([series.time_dimension, series.bucket, series.season_length], ['month', 'month', 2]);
    assert.deepEqual(points(series), [['2026-01-01', '103.00', 'up'], ['2026-06-01', '200.00', 'up']]);
    const ordered = series.anomalies.toSorted((a, b) => a.period.localeCompare(b.period));
    assert.deepEqual(ordered.map(item => [item.phase_samples, item.baseline_median, item.baseline_mad]),
      [[6, 3.5, 1.5], [5, 102, 1]]);
    assert.deepEqual([series.baseline_buckets, series.assessment_buckets, series.assessment_missing,
      series.assessed], [11, 7, 1, 6]);
    assert.deepEqual(series.changes, []);
    assert.equal(Object.hasOwn(series, 'trend'), false);
  });
});

test('a calibrated per-metric floor filters routine meter jitter and is bound to the replay', async () => {
  // The meter contract declares a quarter-unit tolerance before either
  // window is evaluated. Routine deviations at that exact limit are null
  // controls. The three high readings and one low reading are injected.
  const baseline = ['10.00', '10.00', '9.75', '10.00', '10.25', '10.00', '10.00'];
  const assessment = ['10.25', '10.25', '10.25', '10.00', '11.00', '11.00', '11.00', '10.00', '8.75'];
  await withData(daily, baseline, assessment, async read => {
    let reads = 0;
    const host = {
      ...owner((...args) => {
        reads++;
        return read(...args);
      }, daily, { reuse: {
        principal_id: 'operator', policy_version: 'v1', source_version: 'v1', data_revision: 'v1',
      } }),
      retain_for_replay: true,
    };
    const original = await run(daily, host);
    const ordinaryAlerts = original.result.series.anomalies.map(item => item.period);
    assert.equal(ordinaryAlerts.length, 7);
    assert.equal(original.result.series.changes.length, 2);
    const defaults = await run(daily, { ...host, anomaly_minimum_deviations: { revenue: 0, orders: 10 } });
    assert.equal(defaults.result.manifest.plan_fingerprint, original.result.manifest.plan_fingerprint);
    assert.equal(defaults.result.manifest.result_fingerprint, original.result.manifest.result_fingerprint);

    const floors = { revenue: 0.25 };
    const calibrated = { ...host, anomaly_minimum_deviations: floors };
    const session = await run(daily, { ...calibrated, authorize(...args) {
      floors.revenue = 0;
      return host.authorize(...args);
    } });
    assert.equal(session.status, 'completed');
    const { series, manifest, evidence } = session.result;
    assert.equal(series.method.minimum_deviation, 0.25);
    assert.deepEqual(series.anomalies.map(item => item.period),
      ['2026-01-12', '2026-01-13', '2026-01-14', '2026-01-16']);
    assert.ok(series.anomalies.every(item => ordinaryAlerts.includes(item.period) && item.score === null));
    assert.deepEqual(series.changes, [{ start: '2026-01-12', confirmed_at: '2026-01-14', direction: 'up' }]);
    assert.notEqual(manifest.plan_fingerprint, original.result.manifest.plan_fingerprint);
    assert.notEqual(manifest.result_fingerprint, original.result.manifest.result_fingerprint);
    const { request, schema_version, ...altered } = structuredClone(session);
    altered.result.series.method.minimum_deviation = 0;
    altered.result.manifest.result_fingerprint = resultFingerprint(request, altered.result);
    assert.throws(() => validateAnalysisSession(altered, session.request), { code: 'INVALID_RESULT' });

    const before = reads;
    await assert.rejects(replayAnalysis(model, session, calibrated), { code: 'ACCESS_DENIED' });
    await assert.rejects(getAnalysisEvidence(model, session, evidence[0].evidence_id, calibrated),
      { code: 'ACCESS_DENIED' });
    assert.equal(reads, before);
    floors.revenue = 0.25;
    assert.deepEqual(await getAnalysisEvidence(model, session, evidence[0].evidence_id, calibrated), evidence[0]);
    const replayed = await (await replayAnalysis(model, session, calibrated)).result;
    assert.equal(replayed.result.manifest.replay_of, session.session_id);
    assert.equal(replayed.result.manifest.result_fingerprint, manifest.result_fingerprint);
    assert.equal(reads, before + 2);
  });
});

test('anomaly publication requires the findings from the authorized bucket values', async t => {
  const broken = ['10.00', '20.50', '20.75', null, '21.00', '21.25', '10.00', '10.00', '10.00'];
  await withData(daily, dailyBaseline, broken, async read => {
    const { request, schema_version, ...record } = await run(daily, owner(read, daily));
    assert.equal(record.status, 'partial');
    assert.equal(record.result.series.assessment_missing, 1);
    assert.equal(record.result.series.anomalies.length, 4);
    assert.deepEqual(record.result.series.changes, []);
    assert.deepEqual(validateAnalysisSession(structuredClone(record), request).result.series, record.result.series);

    await t.test('a new authorization needs its own detector run', async () => {
      const grant = owner(read, daily).authorize();
      const fresh = validateAnalysisRequest(daily, { ...grant, budget: request.budget });
      assert.deepEqual(fresh, request);
      assert.throws(() => validateAnalysisSession(structuredClone(record), fresh), { code: 'INVALID_RESULT' });
      const next = await run(daily, owner(read, daily));
      assert.notEqual(next.request, request);
      assert.deepEqual(next.result.series.anomalies, record.result.series.anomalies);
    });

    for (const [description, alter] of [
      ['shift across an absent day', series => {
        series.changes.push({ start: '2026-01-10', confirmed_at: '2026-01-12', direction: 'up' });
      }],
      ['shift over three observed days below threshold', series => {
        series.changes.push({ start: '2026-01-14', confirmed_at: '2026-01-16', direction: 'down' });
      }],
      ['anomaly moved onto a normal day', series => { series.anomalies[0].period = '2026-01-16'; }],
      ['inflated finding on a real anomaly day', series => {
        Object.assign(series.anomalies[0], { observed: '99.00', score: 0.6744897501960817 * 89 / 0.25 });
      }],
      ['omitted threshold-crossing finding', series => { series.anomalies.pop(); }],
      ['removed missing-data warning', (_, result) => {
        result.warnings = result.warnings.filter(code => code !== 'MISSING_OBSERVATIONS');
      }],
      ['invented no-findings warning', (_, result) => { result.warnings.push('NO_FINDINGS'); }],
    ]) {
      await t.test(description, () => {
        const altered = structuredClone(record);
        alter(altered.result.series, altered.result);
        // A draft can recompute the public graph and fingerprint without access
        // to the authorized observations.
        altered.result.claim_graph = claimGraph(altered.result);
        altered.result.manifest.result_fingerprint = resultFingerprint(request, altered.result);
        assert.throws(() => validateAnalysisSession(altered, request), { code: 'INVALID_RESULT' });
      });
    }
  });
});

test('reject noncontiguous and misaligned periods, wrong dimensions and raw caller observations', async () => {
  const beforeSQL = async () => assert.fail('invalid input reached the SQL owner');
  for (const request of [
    { ...daily, period: span('2026-01-09', '2026-01-17') },
    { ...daily, period: span('2026-01-07', '2026-01-17') },
    { ...daily, period: { ...daily.period, timezone: 'Asia/Tokyo' } },
    { ...monthly, period: span('2025-12-01', '2026-07-02') },
    { ...monthly, baseline_period: span('2025-01-02', '2025-12-01') },
    { ...daily, time_dimension: 'raw_date' }, { ...daily, time_dimension: 'delivery_day' },
    { ...daily, time_dimension: 'week' }, { ...daily, time_dimension: 'region' },
    { ...daily, season_length: 0 }, { ...daily, observations: ['10.00'] }, { ...daily, minimum_deviation: 1 },
  ]) {
    const allowed = owner(beforeSQL, daily, { dimensions: Object.keys(model.dimensions) });
    await assert.rejects(startAnalysis(model, request, allowed), { code: 'INVALID_REQUEST' });
  }
  const denied = owner(beforeSQL, daily, { dimensions: ['month'] });
  await assert.rejects(startAnalysis(model, daily, denied), { code: 'ACCESS_DENIED' });
  const tooWide = { ...daily, baseline_period: span('2020-01-01', daily.period.start) };
  await assert.rejects(startAnalysis(model, tooWide, owner(beforeSQL, daily)), { code: 'LIMIT_EXCEEDED' });
  for (const floors of [null, { revenue: -1 }, { revenue: Infinity }, { revenue: '0.25' }, { unknown: 1 }]) {
    const host = { authorize: beforeSQL, anomaly_minimum_deviations: floors };
    await assert.rejects(startAnalysis(model, daily, host), { code: 'INVALID_REQUEST' });
  }
});

test('absence of whole-period coverage prevents anomaly reads and findings', async () => {
  const existing = owner(() => assert.fail('no SQL when coverage is unproven'), daily).authorize();
  const incomplete = { ...existing.snapshot, coverage: span('2026-01-02', daily.period.end_exclusive) };
  const { coverage, ...unknown } = existing.snapshot;
  const stale = { ...existing.snapshot, observed_at: '2026-01-16T23:59:59Z' };
  for (const [snapshot, warning] of [
    [incomplete, 'OUTSIDE_COVERAGE'], [unknown, 'COVERAGE_UNKNOWN'], [stale, 'SNAPSHOT_BEFORE_ASSESSMENT_END'],
  ]) {
    const session = await run(daily, { authorize: () => ({ ...existing, snapshot }) });
    assert.equal(session.result.outcome, 'insufficient_data');
    assert.deepEqual(session.result.claims, []);
    assert.equal(session.result.series?.anomalies.length ?? 0, 0);
    assert.ok(session.result.warnings.includes(warning));
    const { request, schema_version, ...draft } = structuredClone(session);
    draft.result.warnings = ['NO_FINDINGS'];
    draft.result.manifest.result_fingerprint = resultFingerprint(request, draft.result);
    assert.throws(() => validateAnalysisSession(draft, session.request), { code: 'INVALID_RESULT' });
  }
});

test('too few historical samples suppress all findings without concealing calendar gaps', async () => {
  const sparse = ['9.75', '10.00', '10.25', '10.50', null, null, null];
  await withData(daily, sparse, dailyAssessment, async read => {
    const { result } = await run(daily, owner(read, daily));
    assert.equal(result.outcome, 'insufficient_data');
    assert.deepEqual(result.claims, []);
    assert.deepEqual([result.series.baseline_buckets, result.series.baseline_missing, result.series.assessed], [7, 3, 0]);
    assert.deepEqual(result.series.anomalies, []);
    assert.deepEqual(result.series.changes, []);
    assert.ok(result.warnings.includes('INSUFFICIENT_BASELINE'));
  });
});

test('refuse scoring when an exact decimal cannot be converted safely', async () => {
  const unsafe = dailyAssessment.with(6, '9007199254740993.25');
  await withData(daily, dailyBaseline, unsafe, async read => {
    const { result } = await run(daily, { ...owner(read, daily), anomaly_minimum_deviations: { revenue: 0.25 } });
    assert.equal(result.outcome, 'insufficient_data');
    assert.deepEqual(result.claims, []);
    assert.deepEqual(result.series.anomalies, []);
    assert.deepEqual(result.series.changes, []);
    assert.equal(result.series.assessed, 0);
    assert.equal(result.series.method.minimum_deviation, 0.25);
    assert.ok(result.warnings.includes('UNSAFE_SERIES_VALUE'));
    assert.doesNotMatch(JSON.stringify(result), /9007199254740993\.25/);
  });
});

test('cap the most significant findings and enforce the shared query and row budgets', async () => {
  await withDaily(async read => {
    let calls = 0;
    const counted = (...args) => { calls++; return read(...args); };
    const capped = await run({ ...daily, budget: { top_k: 2 } }, owner(counted, daily));
    assert.deepEqual(points(capped.result.series), [['2026-01-11', '21.00', 'up'], ['2026-01-14', '30.25', 'up']]);
    assert.ok(capped.result.warnings.includes('TOP_K_TRUNCATED'));
    assert.equal(calls, 2);
    for (const host of [
      owner(() => assert.fail('query budget cannot fund both periods'), daily, {}, { max_queries: 1 }),
      owner(counted, daily, { budget: { max_rows: 3, max_bytes: 65_536, timeout_ms: 5000 } }),
    ]) {
      const constrained = await run(daily, host);
      assert.equal(constrained.status, 'failed');
      assert.equal(constrained.error, 'LIMIT_EXCEEDED');
      assert.equal(constrained.result, undefined);
    }
  });
});

test('a result bucket outside the permitted span cannot enter the published series', async () => {
  await withDaily(async read => {
    let changed = false;
    const inconsistent = async (...args) => (await read(...args)).map(row => {
      if (row.d0 !== daily.baseline_period.start) return row;
      changed = true;
      return { ...row, d0: '2025-12-31' };
    });
    const rejected = await run(daily, owner(inconsistent, daily));
    assert.equal(changed, true);
    assert.equal(rejected.status, 'failed');
    assert.equal(rejected.error, 'INVALID_RESULT');
    assert.equal(rejected.result, undefined);
  });
});

test('normal observations do not become findings solely because the series was assessed', async () => {
  const clean = dailyAssessment.map(() => '10.00');
  await withData(daily, dailyBaseline, clean, async read => {
    const { session_id, request, status, budget_usage, result } = await run(daily, owner(read, daily));
    assert.equal(result.outcome, 'verified');
    assert.equal(result.series.assessed, clean.length);
    assert.deepEqual(result.series.anomalies, []);
    assert.deepEqual(result.series.changes, []);
    assert.equal(result.series.trend.direction, 'flat');
    assert.equal(result.series.trend.slope_per_bucket, 0);
    assert.ok(result.warnings.includes('NO_FINDINGS'));
    assert.deepEqual(result.series.method, {
      name: 'seasonal_mad', version: 1, threshold: 3.5, shift_threshold: 2,
      change_window: 3, minimum_deviation: 0, minimum_samples: 5,
      phases: [{ phase: 0, baseline_samples: 6, assessment_samples: 9 }],
    });
    for (const mutate of [
      series => { delete series.method; },
      series => { series.method.threshold = 4; },
      series => { series.method.phases[0].baseline_samples--; },
      series => { series.method.phases[0].assessment_samples--; },
    ]) {
      const copy = structuredClone(result);
      mutate(copy.series);
      assert.throws(() => validateAnalysisSession({ session_id, status, budget_usage, result: copy }, request),
        { code: 'INVALID_RESULT' });
    }
  });
});

test('describe a small consistent slope without a point or shift alert', async () => {
  const clean = dailyAssessment.map((_, index) => (9.96 + index / 100).toFixed(2));
  await withData(daily, dailyBaseline, clean, async read => {
    const { result } = await run(daily, owner(read, daily));
    assert.equal(result.outcome, 'verified');
    assert.deepEqual(result.series.anomalies, []);
    assert.deepEqual(result.series.changes, []);
    assert.equal(result.series.trend.direction, 'up');
    assert.ok(Math.abs(result.series.trend.slope_per_bucket - 0.01) < 1e-14);
    assert.equal(result.warnings.includes('NO_FINDINGS'), false);
  });
});

test('refuse a snapshot change between baseline and assessment', async () => {
  await withDaily(async read => {
    let calls = 0;
    const base = owner((...args) => { calls++; return read(...args); }, daily).authorize();
    const host = { authorize: () => calls ? { ...base, snapshot: { ...base.snapshot, id: 'changed' } } : base };
    const rejected = await run(daily, host);
    assert.equal(rejected.status, 'failed');
    assert.equal(rejected.error, 'INVALID_SOURCE');
    assert.equal(rejected.result, undefined);
    assert.equal(calls, 1);
  });
});
