// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyze, registerDataset } from 'akidb-a';
import { planChart } from '../examples/chart-query.mjs';
import { common, definition, model, permit, policy } from './support/catalog.mjs';

const groups = { columns: ['region', 'status'], metrics: ['orders'] };
const total = { columns: [], metrics: ['orders'] };
const paid = { col: 'status', op: '==', val: 'paid' };
const ordered = groups.columns.map(name => [name, true]);
const plan = query => planChart(model, query, common.budget);

test('declines dynamic objects without invoking traps or letting a column change after validation', () => {
  let invoked = false;
  const trap = {
    get() { invoked = true; return 'region'; },
    ownKeys() { invoked = true; throw new Error('unexpected'); },
  };
  for (const input of [
    new Proxy(groups, trap),
    { ...groups, metrics: new Proxy(groups.metrics, trap) },
    { ...groups, filters: [new Proxy(paid, trap)] },
    { ...groups, orderby: [new Proxy(ordered[0], trap), ordered[1]] },
  ]) assert.equal(plan(input), null);
  assert.equal(invoked, false);
});
function reject(field, cases) {
  for (const [i, value] of cases.entries()) {
    assert.equal(plan({ ...groups, [field]: value }), null, `${String(field)} case ${i + 1}`);
  }
}

test('copy an exact plan with all eight operators, retaining order and omitting values for NULL tests', () => {
  const operators = [
    ['status', '==', 'eq', 'paid'], ['status', '!=', 'neq', ''], ['status', '<', 'lt', 'void'],
    ['status', '<=', 'lte', 'void'], ['status', '>', 'gt', 'pending'], ['quantity', '>=', 'gte', '3'],
    ['account', 'IS NULL', 'is_null'], ['region', 'IS NOT NULL', 'not_null'],
  ];
  const query = {
    columns: ['month', 'status', 'region'], metrics: ['units', 'paid', 'orders'], row_limit: 12,
    filters: operators.map(([col, op, , val]) => val === undefined ? { col, op } : { col, op, val }),
  };
  query.orderby = query.columns.map(col => [col, true]);
  const budget = { ...common.budget };
  const result = planChart(model, query, budget);
  query.columns.pop();
  query.metrics.reverse();
  query.filters[0].val = 'changed';
  query.filters.pop();
  query.orderby.length = 0;
  query.row_limit = 1;
  Object.assign(budget, { max_rows: 2, timeout_ms: 1 });
  assert.deepEqual(result, {
    dataset: 'orders', version: 7, mode: 'exact', group_by: ['month', 'status', 'region'],
    metrics: ['units', 'paid', 'orders'], budget: { ...common.budget, max_rows: 12 },
    filters: operators.map(([dimension, , op, value]) =>
      value === undefined ? { dimension, op } : { dimension, op, value }),
  });
});

test('accept six groups and twelve metrics, reject the next registered name in either list', () => {
  const wide = registerDataset({
    ...definition, metrics: {
      ...definition.metrics,
      min_units: { ...definition.metrics.units, aggregation: 'min' },
      max_units: { ...definition.metrics.units, aggregation: 'max' },
      statuses: { ...definition.metrics.clients, column: 'status' },
    },
  });
  const columns = ['flag', 'time', 'region', 'status', 'day', 'price'];
  const registered = Object.keys(wide.metrics);
  assert.equal(registered.length, 13);
  const metrics = registered.slice(0, 12);
  const translate = query => planChart(wide, query, common.budget);
  assert.deepEqual(translate({ columns, metrics }), {
    dataset: wide.dataset, version: wide.version, mode: 'exact', budget: common.budget, group_by: columns, metrics,
  });
  assert.equal(translate({ columns: [...columns, 'month'], metrics }), null);
  assert.equal(translate({ columns, metrics: registered }), null);
});

test('accept optional ascending group order only when it matches the full projection', () => {
  for (const query of [groups, total, { ...groups, orderby: ordered }, { ...groups, orderby: [] },
    { ...total, orderby: [] }, { ...groups, filters: [] }]) {
    assert.deepEqual(plan(query), {
      dataset: model.dataset, version: model.version, mode: 'exact', budget: common.budget,
      group_by: query.columns, metrics: query.metrics, ...('filters' in query ? { filters: [] } : {}),
    });
  }
  const [first, last] = ordered;
  reject('orderby', [
    [first], [last, first], [first, first], [...ordered, ['month', true]], groups.columns,
    [['sales', true], last], [['region', false], last], [first, ['status', true, false]],
    [first, ['status']], [first, new Array(2)], [Object.assign([...first], { extra: true }), last],
    ...[false, 1, 'true'].map(direction => [first, ['status', direction]]),
  ]);
  assert.equal(plan({ ...total, orderby: [first] }), null);
});

test('translate the neutral defaults emitted in a sealed Rails chart query', () => {
  const normalized = {
    ...total, filters: [paid], orderby: [], row_limit: 1000,
    row_offset: 0, is_rowcount: false, result_type: 'full', extras: {}, time_range: 'No filter',
  };
  assert.deepEqual(plan(normalized), plan({ ...total, filters: [paid] }));
  reject('row_offset', [1, -1, -0, '0', null]);
  reject('is_rowcount', [true, 0, null]);
  reject('result_type', ['results', 'query', 'samples', null]);
  reject('time_range', ['2026-01-01 : 2026-02-01', 'Last day', '', null]);
  reject('extras', [{ where: 'false' }, { having: 'false' }, { time_grain_sqla: 'P1D' }, [], null]);
});

test('refuse raw plans, extra fields, non-data objects and malformed lists', () => {
  for (const query of [null, undefined, true, 1, 'query', [], () => groups, {}, { columns: [] },
    { metrics: ['orders'] }, Object.create(groups), { ...common, group_by: [], metrics: ['orders'] }]) {
    assert.equal(plan(query), null);
  }
  for (const key of ['dataset', 'version', 'mode', 'period', 'grouping', 'top_k', 'budget', 'workspace_id',
    'credentials', 'sql', 'path', 'orderBy', 'limit', '__proto__', Symbol('hidden')]) reject(key, [true]);
  for (const [field, list] of Object.entries({ ...groups, filters: [paid], orderby: ordered })) {
    reject(field, [null, undefined, 1, list[0], { ...list, length: list.length }, new Array(list.length),
      [list[0], , list[0]], Object.assign([...list], { extra: true })]);
  }
  for (const [field, [name]] of Object.entries(groups)) {
    reject(field, [[1], [new String(name)], [name, name], [name.toUpperCase()], [' ' + name],
      ['unknown'], ['workspace_id'], ['constructor'], ['__proto__'], [name + '; SELECT 1']]);
  }
  reject('metrics', [[]]);
  assert.equal(plan({ ...total, metrics: [] }), null);
});

test('reject malformed filters, unsupported operators, invalid values and a ninth filter', () => {
  const invalid = [
    null, [], 'status', {}, { op: '==', val: 'paid' }, { col: 'status', val: 'paid' }, { col: 'status', op: '==' },
    Object.create(paid), Object.assign(Object.create({ val: 'paid' }), { col: 'status', op: '==' }),
    { ...paid, extra: true }, { ...paid, value: 'paid' },
    ...['unknown', 'workspace_id', 'Status', 'constructor'].map(col => ({ ...paid, col })),
    ...['=', 'eq', 'LIKE', 'is null', 'IS NULL ', 'constructor'].map(op => ({ ...paid, op })),
    ...[1, true, null, undefined, 1n, ['paid'], { text: 'paid' }, new String('paid')].map(val => ({ ...paid, val })),
    ...['IS NULL', 'IS NOT NULL'].flatMap(op => [null, '', undefined].map(val => ({ col: 'status', op, val }))),
  ];
  reject('filters', [Array(9).fill(paid), ...invalid.map(filter => [filter])]);
});

test('cap rows at the tighter limit and validate both budgets at their exact bounds', () => {
  const budget = common.budget;
  for (const [row_limit, max_rows] of [[1, 1], [20, 20], [50, 50], [51, 50], [10_000, 50]]) {
    assert.deepEqual(plan({ ...total, row_limit }).budget, { ...budget, max_rows });
  }
  const invalid = [0, -1, 0.5, 1.5, NaN, Infinity, -Infinity, '1', true, false, null, undefined, 10n,
    [10], { value: 10 }, new Number(10)];
  reject('row_limit', [...invalid, 10_001]);
  for (const [field, max] of [['max_rows', 10_000], ['timeout_ms', 60_000]]) {
    for (const value of [1, max]) {
      const limits = { ...budget, [field]: value };
      assert.deepEqual(planChart(model, total, limits).budget, limits);
    }
    for (const value of [...invalid, max + 1]) {
      assert.equal(planChart(model, total, { ...budget, [field]: value }), null);
    }
  }
  for (const limits of [null, undefined, {}, Object.create(budget), policy.budget]) {
    assert.equal(planChart(model, total, limits), null);
  }
});

test('never invoke request getters or callbacks, including nested list entries and budget fields', () => {
  let calls = 0;
  const callback = () => { calls++; };
  const getter = (target, key) => Object.defineProperty(target, key, { get: callback });
  for (const key of ['columns', 'metrics', 'filters', 'orderby', 'row_limit', 'extras',
    'row_offset', 'is_rowcount', 'result_type', 'time_range']) {
    assert.equal(plan(getter({ ...groups }, key)), null);
  }
  reject('extras', [getter({}, 'where'), new Proxy({}, { ownKeys: callback })]);
  for (const key of ['max_rows', 'timeout_ms']) {
    assert.equal(planChart(model, total, getter({ ...common.budget }, key)), null);
  }
  for (const key of ['col', 'op', 'val']) reject('filters', [[getter({ ...paid }, key)]]);
  for (const [field, list] of Object.entries({ ...groups, filters: [paid], orderby: ordered })) {
    reject(field, [getter([...list], 0)]);
  }
  reject('orderby', [[getter([...ordered[0]], 1), ordered[1]]]);
  reject('filters', [[{ ...paid, val: callback }]]);
  reject('transform', [callback]);
  assert.equal(calls, 0);
});

test('the SDK enforces grants and refuses oversized results without truncation', async () => {
  const row = { valid_source: true, valid_grain: true, valid_relationships: true,
    output_rows: 1n, level_id: 0n, m0_0: '5' };
  let reads = 0;
  const read = async () => { reads++; return [row]; };
  const result = await analyze(model, plan(total), permit(read));
  assert.equal(result.exact, true);
  assert.deepEqual(result.rows, [{ orders: '5' }]);
  for (const [query, grant, code] of [
    [groups, { dimensions: [] }, 'ACCESS_DENIED'],
    [total, { metrics: [] }, 'ACCESS_DENIED'],
    [{ ...total, filters: [paid] }, { dimensions: ['region'] }, 'ACCESS_DENIED'],
    [{ ...total, row_limit: 10_000 }, { budget: { ...policy.budget, max_rows: 10 } }, 'LIMIT_EXCEEDED'],
    [total, { budget: { ...policy.budget, timeout_ms: 1 } }, 'LIMIT_EXCEEDED'],
    [{ ...total, filters: [{ col: 'quantity', op: '==', val: '1.2' }] }, {}, 'INVALID_REQUEST'],
  ]) {
    const translated = plan(query);
    assert.ok(translated);
    await assert.rejects(analyze(model, translated, permit(read, grant)), { code });
  }
  assert.equal(reads, 1);
  const two = [{ ...row, d0: 'West', output_rows: 2n }, { ...row, d0: 'East', output_rows: 2n }];
  await assert.rejects(analyze(model, plan({ ...total, columns: ['region'], row_limit: 1 }), permit(async () => two)),
    { code: 'LIMIT_EXCEEDED' });
});
