// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { adviseRollups, registerDataset } from 'akidb-a';
import { metricDefinition } from './support/metrics.mjs';

const rollup = (dimensions, metrics) => ({ version: 1, dimensions, metrics });
const model = registerDataset({
  ...metricDefinition,
  dimensions: { ...metricDefinition.dimensions, region_alias: { ...metricDefinition.dimensions.region } },
  rollups: {
    wide_day: rollup(['day', 'region', 'status'], ['orders', 'sales', 'units']),
    wide_month: rollup(['month', 'region', 'status'], ['orders', 'sales', 'units']),
    distinct_daily: rollup(['day', 'region'], ['clients']),
    region_total: rollup(['region'], ['orders']),
    status_total: rollup(['status'], ['orders']),
    day2: rollup(['day', 'region'], ['orders', 'sales']),
    day_2: rollup(['day', 'region'], ['orders', 'sales']),
    account_daily: rollup(['day', 'account'], ['orders', 'sales']),
  },
});

const month = { start: '2026-11-01', end_exclusive: '2026-12-01', timezone: 'UTC' };
const request = (group_by = ['day', 'region'], metrics = ['orders'], extra = {}) => ({
  dataset: model.dataset, version: model.version, mode: 'exact', budget: { max_rows: 100, timeout_ms: 1000 },
  group_by, metrics, ...extra,
});
const query = (id, plan, rollup_us = {}, raw_us = 100, executions = 1) => ({ id, request: plan, rollup_us, raw_us, executions });
const cost = (name, storage_bytes = 1, build_us = 0, maintenance_us = 0) => ({
  rollup: name, storage_bytes, build_us, maintenance_us,
});
const limits = (max_bytes, max_build_us = 0) => ({ max_bytes, max_build_us });
const golden = (selected, routes, storage_bytes, build_us, maintenance_us, scan_us, raw_us) => ({
  selected, routes, storage_bytes, build_us, maintenance_us, scan_us,
  total_us: scan_us + build_us + maintenance_us, raw_us, savings_us: raw_us - scan_us - build_us - maintenance_us,
});

function deepFreeze(value) {
  for (const member of Object.values(value)) if (member && typeof member === 'object') deepFreeze(member);
  return Object.freeze(value);
}

// Exhaustive oracle with hand-declared per-query eligibility, independent of
// the production matcher and its cost arithmetic.
function oracle(workload, candidates, budget, eligible) {
  const subsets = candidates.reduce((seen, candidate) => [...seen, ...seen.map(set => [...set, candidate])], [[]]);
  const total = (list, field) => list.reduce((sum, entry) => sum + BigInt(entry[field]), 0n);
  const raw = workload.reduce((sum, entry) => sum + BigInt(entry.executions) * BigInt(entry.raw_us), 0n);
  const viable = [];
  for (const subset of subsets) {
    const storage = total(subset, 'storage_bytes');
    const build = total(subset, 'build_us');
    if (storage > BigInt(budget.max_bytes) || build > BigInt(budget.max_build_us)) continue;
    const selected = subset.map(item => item.rollup).sort();
    const maintenance = total(subset, 'maintenance_us');
    let scan = 0n;
    const routes = workload.map(entry => {
      const named = selected.filter(name => eligible[entry.id].includes(name) && Object.hasOwn(entry.rollup_us, name));
      const read_us = Math.min(entry.raw_us, ...named.map(name => entry.rollup_us[name]));
      const rollup = read_us === entry.raw_us ? null : named.find(name => entry.rollup_us[name] === read_us);
      scan += BigInt(read_us) * BigInt(entry.executions);
      return { id: entry.id, rollup, read_us };
    });
    viable.push(golden(selected, routes, Number(storage), Number(build), Number(maintenance), Number(scan), Number(raw)));
  }
  viable.sort((left, right) => {
    for (const field of ['total_us', 'storage_bytes', 'build_us']) if (left[field] !== right[field]) return left[field] - right[field];
    if (left.selected.length !== right.selected.length) return left.selected.length - right.selected.length;
    const a = left.selected.join(',');
    const b = right.selected.join(',');
    return a < b ? -1 : Number(a > b);
  });
  return viable[0];
}

test('portfolio minimizes weighted workload cost under both budgets, including build and maintenance', () => {
  const candidates = [cost('status_total', 5, 8, 8), cost('wide_day', 8, 20, 10), cost('region_total', 5, 8, 8)];
  const workload = [
    query('region', request(['region']), { wide_day: 30, region_total: 1, status_total: 0 }, 100, 10),
    query('status', request(['status']), { wide_day: 30, region_total: 0, status_total: 1 }, 100, 10),
    query('joint', request(['region', 'status']), { wide_day: 1, region_total: 0, status_total: 0 }),
  ];
  const eligible = { region: ['wide_day', 'region_total'], status: ['wide_day', 'status_total'], joint: ['wide_day'] };
  for (const budget of [limits(0, 0), limits(8, 20), limits(10, 15), limits(10, 20), limits(18, 36)]) {
    const input = deepFreeze(structuredClone({ candidates, workload, budget }));
    const result = adviseRollups(model, input);
    assert.deepEqual(result, oracle(workload, candidates, budget, eligible));
    assert.deepEqual(adviseRollups(model, { ...input, candidates: input.candidates.toReversed() }), result);
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.selected) && Object.isFrozen(result.routes));
    assert.ok(result.routes.every(route => Object.isFrozen(route)));
  }
  assert.deepEqual(adviseRollups(model, { candidates, workload, budget: limits(10, 20) }), golden(
    ['region_total', 'status_total'], [{ id: 'region', rollup: 'region_total', read_us: 1 },
      { id: 'status', rollup: 'status_total', read_us: 1 }, { id: 'joint', rollup: null, read_us: 100 }],
    10, 16, 16, 120, 2100,
  ));
});

test('eligibility matches exact calendar, filters, computed leaves and distinct cell grain', () => {
  const filter = dimension => [{ dimension, op: 'eq', value: 'paid' }];
  const cases = [
    ['wide_month', [
      ['aligned', request(['month', 'region'], ['orders'], { period: month }), true],
      ['cut', request(['month', 'region'], ['orders'], { period: { ...month, start: '2026-11-02' } }), false],
      ['finer', request(['day', 'region'], ['orders'], { period: month }), false],
      ['alias', request(['month', 'region_alias'], ['orders'], { period: month }), true],
      ['computed-window', request(['month', 'region'], ['previous_sales'], { period: month }), true],
      ['computed-ratio', request(['month', 'region'], ['per_unit'], { period: month }), true],
      ['filtered-leaf-missing', request(['month', 'region'], ['paid'], { period: month }), false],
      ['filter-column-stored', request(['region'], ['orders'], { period: month, filters: filter('status') }), true],
      ['filter-column-missing', request(['region'], ['orders'], { period: month, filters: filter('account') }), false],
    ]],
    ['distinct_daily', [
      ['whole-cell', request(['day', 'region'], ['clients'], { period: month }), true],
      ['whole-cell-alias', request(['region_alias', 'day'], ['clients'], { period: month }), true],
      ['coarser-time', request(['month', 'region'], ['clients'], { period: month }), false],
      ['dropped-region', request(['day'], ['clients'], { period: month }), false],
      ['grouping-sets', request(['day', 'region'], ['clients'], { period: month, grouping: 'cube' }), false],
    ]],
    ['region_total', [
      ['undated', request(['region']), true],
      ['period-without-time-key', request(['region'], ['orders'], { period: month }), false],
      ['same-type-unrelated-dimension', request(['account']), false],
    ]],
  ];
  for (const [name, samples] of cases) {
    const workload = samples.map(([id, plan]) => query(id, plan, { [name]: 1 }));
    const result = adviseRollups(model, { candidates: [cost(name)], workload, budget: limits(1) });
    assert.deepEqual(result.selected, [name]);
    assert.deepEqual(result.routes, samples.map(([id, , matches]) => ({
      id, rollup: matches ? name : null, read_us: matches ? 1 : 100,
    })));
  }
});

test('per-query ties use facts first and then ASCII order, and missing measurements are ignored', () => {
  const workload = [
    query('needs-day2', request(), { day2: 10, day_2: 50 }),
    query('needs-day_2', request(), { day2: 50, day_2: 10 }),
    query('rollup-tie', request(), { day2: 10, day_2: 10 }),
    query('raw-tie', request(), { day2: 10, day_2: 10 }, 10),
    query('measured-one', request(), { day_2: 11 }, 40),
    query('measured-neither', request(), {}, 7),
  ];
  const result = adviseRollups(model, { workload, candidates: [cost('day_2'), cost('day2')], budget: limits(2) });
  assert.deepEqual(result.selected, ['day2', 'day_2']);
  assert.deepEqual(result.routes.map(({ rollup, read_us }) => [rollup, read_us]), [
    ['day2', 10], ['day_2', 10], ['day2', 10], [null, 10], ['day_2', 11], [null, 7],
  ]);
});

test('portfolio ties compare storage, build cost, number of rollups, then ASCII names', () => {
  const budget = limits(10, 10);
  const one = [query('one', request(), { day2: 19, day_2: 15 })];
  assert.deepEqual(adviseRollups(model, { workload: one, candidates: [cost('day2', 3, 1), cost('day_2', 2, 5)], budget })
    .selected, ['day_2']);
  assert.deepEqual(adviseRollups(model, { workload: one, candidates: [cost('day2', 2, 1), cost('day_2', 2, 5)], budget })
    .selected, ['day2']);
  const two = [query('one', request(), { day2: 10, day_2: 50, wide_day: 10 }),
    query('two', request(), { day2: 50, day_2: 10, wide_day: 10 })];
  assert.deepEqual(adviseRollups(model, { workload: two,
    candidates: [cost('day_2', 1, 1), cost('day2', 1, 1), cost('wide_day', 2, 2)], budget }).selected, ['wide_day']);
  const lexical = [query('lexical', request(), { day_2: 10, day2: 10 })];
  assert.deepEqual(adviseRollups(model, { workload: lexical, candidates: [cost('day_2'), cost('day2')], budget })
    .selected, ['day2']);
});

test('candidate-free, zero-cost and maximum safe integer workloads preserve exact totals', () => {
  const max = Number.MAX_SAFE_INTEGER;
  const workload = [query('exact-max', request(), {}, max), query('empty-cost', request(), {}, 0, max)];
  assert.deepEqual(adviseRollups(model, { workload, candidates: [], budget: limits(0) }), golden([], [
    { id: 'exact-max', rollup: null, read_us: max }, { id: 'empty-cost', rollup: null, read_us: 0 },
  ], 0, 0, 0, max, max));
  const maximum = adviseRollups(model, { workload: [query('one', request(), { day2: 0 }, max)],
    candidates: [cost('day2', max, max)], budget: limits(max, max) });
  assert.deepEqual(maximum.selected, []);
  assert.equal(maximum.raw_us, max);
  assert.equal(maximum.total_us, max);
  const slower = adviseRollups(model, { workload: [query('slower', request(), { day2: max }, 1, max)],
    candidates: [cost('day2')], budget: limits(1) });
  assert.deepEqual(slower, golden([], [{ id: 'slower', rollup: null, read_us: 1 }], 0, 0, 0, max, max));

  const entries = Array.from({ length: 256 }, (_, i) => query(String(i), request(), {}, 0));
  const candidates = Object.keys(model.rollups).map(name => cost(name));
  const full = adviseRollups(model, { workload: entries, candidates, budget: limits(8) });
  assert.deepEqual(full.selected, []);
  assert.deepEqual(full.routes.map(route => route.id), entries.map(entry => entry.id));
});

test('all eight candidate bits agree with independent subset enumeration across changing workloads', () => {
  const names = Array.from({ length: 8 }, (_, i) => 'day_' + i);
  const catalog = registerDataset({ ...metricDefinition, rollups: Object.fromEntries(
    names.map(name => [name, rollup(['day', 'region'], ['orders'])]),
  ) });
  let state = 0xa71dba;
  function integer(limit) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state * limit / 2 ** 32);
  }
  for (let trial = 0; trial < 24; trial++) {
    const candidates = names.map(name => cost(name, 1 + integer(10), integer(40), integer(40)));
    const budget = limits(integer(50), integer(160));
    const workload = names.map(id => query(id, request(), Object.fromEntries(
      names.filter(() => integer(4)).map(name => [name, integer(65)])), integer(80), 1 + integer(10)));
    const eligible = Object.fromEntries(names.map(id => [id, names]));
    assert.deepEqual(adviseRollups(catalog, { workload, candidates, budget }),
      oracle(workload, candidates, budget, eligible));
  }
});

test('invalid shapes, costs, duplicate names and unknown measurements fail at the boundary', () => {
  const baseline = query('known', request(), { day2: 2 });
  const candidates = [cost('day2')];
  const valid = { workload: [baseline], candidates, budget: limits(3, 3) };
  const invalid = [
    { extra: true }, { workload: [] }, { workload: [baseline, baseline] }, { workload: [baseline, ,] },
    { candidates: [candidates[0], candidates[0]] }, { candidates: [cost('unknown')] },
    { candidates: [cost('day2', 0)] }, { candidates: [cost('day2', 1, -1)] }, { candidates: [cost('day2', 1, 0, 1.5)] },
    { budget: { ...valid.budget, max_bytes: -1 } }, { budget: { ...valid.budget, max_build_us: Infinity } },
    ...[{ id: '' }, { raw_us: -1 }, { raw_us: 1.5 }, { raw_us: Number.MAX_SAFE_INTEGER + 1 }, { executions: 0 },
      { executions: '1' }, { rollup_us: { day2: -1 } }, { rollup_us: { unknown: 0 } }, { rollup_us: { day_2: 0 } },
      { rollup_us: [] }, { request: { ...baseline.request, sql: 'select 1' } }]
      .map(changes => ({ workload: [{ ...baseline, ...changes }] })),
  ];
  for (const changes of invalid) assert.throws(() => adviseRollups(model, { ...valid, ...changes }), { code: 'INVALID_REQUEST' });

  let getters = 0;
  const rollup_us = Object.defineProperty({}, 'day2', { enumerable: true, get() { getters++; return 0; } });
  assert.throws(() => adviseRollups(model, { ...valid, workload: [{ ...baseline, rollup_us }] }), { code: 'INVALID_REQUEST' });
  assert.equal(getters, 0);
  for (const [request, code] of [
    [{ ...baseline.request, metrics: ['unknown'] }, 'UNKNOWN_METRIC'],
    [{ ...baseline.request, group_by: ['unknown'] }, 'UNKNOWN_DIMENSION'],
    [{ ...baseline.request, version: model.version + 1 }, 'VERSION_MISMATCH'],
  ]) assert.throws(() => adviseRollups(model, { ...valid, workload: [{ ...baseline, request }] }), { code });
});

test('array and integer overflow limits reject aggregate cost inputs before optimization', () => {
  const max = Number.MAX_SAFE_INTEGER;
  const one = query('one', request());
  const input = { workload: [one], candidates: [cost('day2')], budget: limits(0) };
  for (const changes of [
    { workload: Array.from({ length: 257 }, (_, i) => ({ ...one, id: String(i) })) },
    { candidates: Array.from({ length: 9 }, () => cost('day2')) },
    { workload: [{ ...one, raw_us: max, executions: 2 }] },
    { workload: [{ ...one, raw_us: max }, { ...one, id: 'another', raw_us: 1 }] },
    { candidates: [cost('day2', max), cost('day_2')] },
    { candidates: [cost('day2', 1, max), cost('day_2', 1, 1)] },
    { candidates: [cost('day2', 1, 0, max), cost('day_2', 1, 0, 1)] },
  ]) assert.throws(() => adviseRollups(model, { ...input, ...changes }), { code: 'LIMIT_EXCEEDED' });
});
