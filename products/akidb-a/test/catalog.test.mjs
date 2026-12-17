// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyze, createAnalyticsRuntime, profileDataset, registerDataset } from 'akidb-a';
import { executePlan } from '../src/execution.mjs';
import { chart, common, definition, model, permit } from './support/catalog.mjs';

const count = { ...chart, metrics: ['orders'] };
const total = { valid_source: true, valid_grain: true, valid_relationships: true,
  output_rows: 1n, level_id: 0n, m0_0: '5' };
const denied = { code: 'ACCESS_DENIED' };

test('profile frequencies and population must fit a nonnegative DuckDB BIGINT', async () => {
  const reply = size => [{ ...total, value: 'East', population_size: size, frequency: size,
    distinct_values: 1n, missing: 0n, minimum: 'East', maximum: 'East' }];
  const request = { ...common, field: 'region' };
  const largest = (1n << 63n) - 1n;
  const accepted = await profileDataset(model, request, permit(async () => reply(largest)));
  assert.equal(accepted.profile.row_count, String(largest));
  await assert.rejects(profileDataset(model, request, permit(async () => reply(largest + 1n))),
    { code: 'INVALID_RESULT' });
});

test('registration snapshots the catalog and pins relationship, metric and dimension versions', () => {
  const source = structuredClone(definition);
  const catalog = registerDataset(source);
  source.metrics.paid.filter.value = 'revoked';
  source.relationships.account.columns.id.type = 'BIGINT';
  assert.equal(catalog.metrics.paid.filter.value, 'paid');
  assert.equal(catalog.relationships.account.columns.id.type, 'VARCHAR');
  assert.equal(catalog.dimensions.month.type, 'DATE');
  assert.equal(catalog.dimensions.price.unit, 'USD');
  assert.throws(() => { catalog.columns.order_id.nullable = true; }, TypeError);
  assert.throws(() => { catalog.metrics.paid.filter.column = 'other'; }, TypeError);
  assert.throws(() => { catalog.grain.pop(); }, TypeError);
});

test('invalid, ambiguous and executable host models fail at registration without invoking getters', () => {
  let touched = false;
  for (const change of [
    m => { m.dataset = 'orders"; SELECT 1'; },
    m => { m.version = 0; },
    m => { m.grain = ['workspace_id', 'account_id']; },
    m => { m.grain = ['order_id']; },
    m => { m.time_field = 'amount'; },
    m => { m.columns.workspace_id.nullable = true; },
    m => { m.columns.status.type = 'DOUBLE'; },
    m => { m.columns.amount.type = 'DECIMAL(9,10)'; },
    m => { m.columns.amount.type = 'DECIMAL(39,2)'; },
    m => { m.columns.amount.type = 'DECIMAL(8,2); DELETE'; },
    m => { m.metrics.orders.aggregation = 'sum'; },
    m => { m.metrics.orders.column = 'quantity'; },
    m => { m.metrics.sales.expression = 'raw_sql'; },
    m => { m.metrics.sales.column = 'account_id'; },
    m => { m.metrics.sales.filter = { column: 'amount', op: 'eq', value: '0.001' }; },
    m => { m.metrics.sales.version = -1; },
    m => { m.metrics.per_unit.denominator = 'unknown'; },
    m => { m.metrics.grouping_id = m.metrics.orders; },
    m => { m.metrics.constructor = m.metrics.orders; },
    m => { m.dimensions.sales = m.dimensions.price; },
    m => { m.dimensions.price.bucket = 'month'; },
    m => { m.dimensions.month.bucket = 'year) --'; },
    m => { m.dimensions.region.relationship = 'unknown'; },
    m => { m.dimensions.status.column = 'workspace_id'; },
    m => { m.relationships.account.cardinality = 'many_to_many'; },
    m => { m.relationships.account.columns.id.nullable = true; },
    m => { m.relationships.account.key = 'quantity'; },
    m => { Object.defineProperty(m, 'dataset', { get() { touched = true; } }); },
    m => { Object.defineProperty(m.dimensions, 'bad', { get() { touched = true; } }); },
    m => { m.metrics[Symbol()] = true; },
  ]) {
    const candidate = structuredClone(definition);
    change(candidate);
    assert.throws(() => registerDataset(candidate), { code: 'INVALID_CATALOG' });
  }
  assert.equal(touched, false);
});

test('unknown versions, dimensions, filters, paths, SQL and approximate modes never reach authorization', async () => {
  let calls = 0;
  const host = { authorize() { calls++; } };
  const bad = (extra, code = 'INVALID_REQUEST') =>
    assert.rejects(analyze(model, { ...chart, ...extra }, host), { code });
  await assert.rejects(analyze({ ...model }, chart, host), { code: 'INVALID_CATALOG' });
  await bad({ version: 6 }, 'VERSION_MISMATCH');
  await bad({ metrics: ['missing'] }, 'UNKNOWN_METRIC');
  await bad({ field: 'region' });
  await assert.rejects(profileDataset(model, { ...chart, field: 'region' }, host), { code: 'INVALID_REQUEST' });
  await bad({ group_by: ['workspace_id'] }, 'UNKNOWN_DIMENSION');
  await bad({ group_by: new Array(1) }, 'UNKNOWN_DIMENSION');
  for (const patch of [
    { path: '/tmp/x' }, { sql: 'select 1' }, { mode: 'approximate' }, { dataset: 'main.orders' },
    { metrics: [] }, { metrics: ['orders', 'orders'] },
    { grouping: 'cube' }, { grouping: 'rollup', group_by: ['month'], top_k: { metric: 'sales', limit: 1 } },
    { grouping: 'cube', group_by: ['month', 'day', 'account', 'status', 'region'] },
    { group_by: ['month'], top_k: { metric: 'sales', limit: 51 } },
    { period: { ...chart.period, start: '2026-02-29' } },
    { period: { ...chart.period, timezone: 'Asia/Tokyo' } },
  ]) await bad(patch);
  for (const [dimension, value] of [['price', 1.23], ['price', '00.1'], ['price', '1e11'],
    ['price', '1.301'], ['price', '10000000000000000000000.00'], ['quantity', '9223372036854775808'],
    ['quantity', '-9223372036854775809'], ['quantity', '5.0'], ['day', '2026-04-31'],
    ['time', '2026-05-12T24:00:00Z'], ['time', '2026-05-12T12:02:00+05:30'],
    ['flag', 'False'], ['status', '\udcff'], ['status', 'hidden\0suffix'], ['workspace_id', 'other']]) {
    await bad({ filters: [{ dimension, op: 'eq', value }] });
  }
  await bad({ filters: [{ dimension: 'flag', op: 'is_null', value: null }] });
  await bad({ filters: [{ dimension: 'status', op: 'like', value: '%' }] });
  await bad({ filters: new Array(1) });
  assert.equal(calls, 0);
});

test('grants must match the exact model, constraints, profile, filter dimensions and every metric', async () => {
  let reads = 0;
  const host = overrides => permit(async () => { reads++; }, overrides);
  for (const overrides of [
    { dataset: registerDataset(definition) }, { metrics: ['orders'] }, { workspace_id: '' },
    { constraints: null }, { constraints: [{ column: 'visible', op: 'eq', value: 1 }] },
    { constraints: [{ column: 'workspace_id', op: 'eq', value: 'A' }] },
  ]) await assert.rejects(analyze(model, chart, host(overrides)), denied);
  await assert.rejects(analyze(model, { ...count,
    filters: [{ dimension: 'price', op: 'not_null' }] }, host({ dimensions: [] })), denied);
  await assert.rejects(profileDataset(model, { ...common, field: 'region' }, host({ profiles: [] })), denied);
  await assert.rejects(analyze(model, chart, host({ snapshot: { complete: false } })), { code: 'INCOMPLETE_SOURCE' });
  await assert.rejects(analyze(model, chart, host({
    snapshot: { id: 's1', complete: true, observed_at: '2026-02-29T00:00:00Z' },
  })), { code: 'INVALID_SOURCE' });
  await assert.rejects(analyze(model, chart, host({
    budget: { timeout_ms: 100, max_rows: 100, max_bytes: 1000 },
  })), { code: 'LIMIT_EXCEEDED' });
  assert.equal(reads, 0);
});

test('binds untrusted inputs before async authorization and removes values and policy from the response', async () => {
  const secret = "O'Brien'\n; DROP TABLE orders --";
  const input = { ...count, filters: [{ dimension: 'status', op: 'eq', value: secret }] };
  const auth = Promise.withResolvers();
  const query = analyze(model, input, {
    authorize(plan, signal, operation) {
      assert.equal(operation, 'analyze');
      assert.equal(signal.aborted, false);
      assert.throws(() => { plan.filters[0].value = 'changed'; }, TypeError);
      return auth.promise;
    },
  });
  input.filters[0].value = 'another';
  let actual;
  auth.resolve(permit(async (sql, bindings) => {
    actual = { sql, bindings };
    return [total];
  }).authorize());
  const response = await query;
  assert.deepEqual(actual.bindings, ['cedar', 'true', '2026-11-01', '2026-12-01', secret, 51n]);
  assert.doesNotMatch(actual.sql + JSON.stringify(response), /O'Brien|cedar|another/);
  assert.deepEqual(response.plan.filters, [{ dimension: 'status', op: 'eq' }]);
  assert.deepEqual(response.rows, [{ orders: '5' }]);
});

test('rejects truncation, malformed owner values, invented rows and excess bytes', async () => {
  const submit = (raw, input = count, overrides) => analyze(model, input, permit(async () => raw, overrides));
  for (const raw of [null, [], [{}], [null], [{ ...total, output_rows: 0n }],
    [{ ...total, output_rows: 2n }], [{ ...total, level_id: 1n }], [{ ...total, valid_grain: 1 }],
    ...[undefined, null, 0, -1n, '1.0', '01', '-1', '9223372036854775808'].map(v => [{ ...total, m0_0: v }])]) {
    await assert.rejects(submit(raw), { code: 'INVALID_RESULT' });
  }
  await assert.rejects(submit([total], count, {
    budget: { timeout_ms: 5000, max_rows: 50, max_bytes: 1 },
  }), { code: 'LIMIT_EXCEEDED' });
  await assert.rejects(submit([{ ...total, output_rows: 51n }]), { code: 'LIMIT_EXCEEDED' });
  const duplicate = { ...total, output_rows: 2n, d0: 'West' };
  await assert.rejects(submit([duplicate, duplicate], { ...count, group_by: ['region'] }),
    { code: 'INVALID_RESULT' });
});

test('an already spent deadline cannot occupy a queue slot or invoke the host', async () => {
  const runtime = createAnalyticsRuntime({ max_queued: 1 });
  let calls = 0;
  const host = runtime.host({ authorize() { calls++; } });
  await assert.rejects(executePlan({ start: performance.now() - 10_000, host, plan: count }),
    { code: 'TIMEOUT' });
  assert.equal(calls, 0);
  assert.equal(runtime.health().peak_active, 0);
  await runtime.close();
});
