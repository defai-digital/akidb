// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerDataset } from 'akidb-a';
import { importSemanticModel } from '../src/import.mjs';
import { context, manifest, osi } from './support/import.mjs';

const find = (result, name, kind = 'metric') => result.report.find(entry => entry.name === name && entry.kind === kind);
const outcome = entry => [entry.status, entry.reason];
const rejected = reason => ['unsupported', reason];
const converted = ['converted', undefined];

/** Change one dbt metric and return its report entry. */
function changed(name, change, edit = () => {}) {
  const document = structuredClone(manifest);
  const given = structuredClone(context);
  change(document.metrics.find(metric => metric.name === name), document, given);
  edit(document);
  return find(importSemanticModel(document, given), name);
}

/** Import one Ossie metric expression over the dbt example. */
function expression(text, edit = () => {}) {
  const document = structuredClone(osi);
  const [model] = document.semantic_model;
  model.metrics = [{ name: 'revenue', expression: { dialects: [{ dialect: 'ANSI_SQL', expression: text }] } }];
  edit(model);
  const result = importSemanticModel(document, context);
  return { ...find(result, 'revenue'), definition: result.drafts[0]?.metrics.revenue };
}

test('a dbt manifest converts what it can prove and reports every other object with its location', () => {
  const result = importSemanticModel(manifest, context);
  assert.deepEqual([result.format, result.format_version, result.complete], ['dbt', '0.214', false]);
  const lost = result.report.filter(entry => entry.status !== 'converted').map(entry => [entry.name, entry.reason]);
  assert.deepEqual(lost, [['big', 'EXPRESSION'], ['median_amount', 'AGGREGATION'], ['filled', 'NULL_FILL'],
    ['regional', 'FILTER'], ['revenue_weekly', 'WINDOW'], ['percent', 'EXPRESSION'], ['revenue_7d', 'WINDOW'],
    ['revenue_all', 'WINDOW'], ['unused', 'UNUSED']]);
  assert.deepEqual(find(result, 'revenue_mtd').notes, ['PERIOD_END']);
  assert.deepEqual(find(result, 'revenue_change').notes, ['LEAP_DAY']);
  for (const { path, name } of result.report) {
    const target = path.slice(1).split('/').reduce((node, key) => node[key], manifest);
    assert.equal(target.name, name);
  }
  const objects = manifest.metrics.length + manifest.semantic_models.reduce((n, model) => n + model.dimensions.length, 0) + 1;
  assert.equal(result.report.filter(entry => entry.kind !== 'measure').length, objects);
  const [draft] = result.drafts;
  assert.equal(result.drafts.length, 1);
  assert.ok(registerDataset(draft));
  assert.deepEqual(draft.metrics.open_share.numerator,
    { aggregation: 'count', filter: { column: 'status', op: 'eq', value: "it's open" } });
  assert.deepEqual(Object.keys(draft.dimensions), ['ordered_at__day', 'ordered_at__week', 'ordered_at__month',
    'ordered_at__quarter', 'ordered_at__year', 'order_status', 'customer__region']);
});

test('the same input gives the same bytes and is not changed', () => {
  for (const document of [manifest, osi]) {
    const before = JSON.stringify([document, context]);
    const once = JSON.stringify(importSemanticModel(document, context));
    assert.equal(JSON.stringify(importSemanticModel(structuredClone(document), structuredClone(context))), once);
    assert.equal(JSON.stringify([document, context]), before);
  }
});

test('only verified format versions are accepted', () => {
  const dbt = (major_version, minor_version) =>
    ({ ...manifest, project_configuration: { dsi_package_version: { major_version, minor_version, patch_version: '0' } } });
  assert.equal(importSemanticModel(dbt('0', '9'), context).format_version, '0.9');
  for (const document of [dbt('0', '10'), dbt('1', '9'), { ...manifest, project_configuration: {} },
    ...['0.2.0', '0.3.0.dev0', '', null, 0.1].map(version => ({ ...osi, version }))]) {
    assert.throws(() => importSemanticModel(document, context), { code: 'UNSUPPORTED_VERSION' });
  }
});

test('missing context is requested by location and never guessed', () => {
  const ask = edit => {
    const given = structuredClone(context);
    edit(given);
    return find(importSemanticModel(manifest, given), 'revenue');
  };
  for (const [edit, path] of [
    [c => { delete c.datasets.orders; }, '/datasets/orders'],
    [c => { delete c.datasets.orders.grain; }, '/datasets/orders/grain'],
    [c => { delete c.datasets.orders.version; }, '/datasets/orders/version'],
    [c => { delete c.datasets.orders.time_field; }, '/datasets/orders/time_field'],
    [c => { delete c.datasets.orders.columns.workspace_id; }, '/datasets/orders/columns/workspace_id'],
    [c => { delete c.datasets.orders.columns.amount; }, '/datasets/orders/columns/amount'],
    [c => { delete c.metrics.revenue; }, '/metrics/revenue/unit'],
  ]) assert.deepEqual(ask(edit), { kind: 'metric', name: 'revenue', path: '/metrics/0', status: 'needs_input',
    reason: 'CONTEXT', context: path });
  for (const edit of [c => { c.datasets.orders.columns.amount.type = 'DOUBLE'; }, c => { c.datasets.orders.grain = ['order_id']; },
    c => { c.other = 1; }, c => { c.metrics.revenue.sql = 'x'; }, c => { c.dimension_version = 0; }, c => { c.metrics = []; }]) {
    assert.throws(() => ask(edit), { code: 'INVALID_CONTEXT' });
  }
});

test('dbt features with another meaning are refused, one metric at a time', () => {
  const where = text => ({ where_filters: [{ where_sql_template: text }] });
  const status = "{{ Dimension('order__order_status') }}";
  for (const [name, change, reason] of [
    ['revenue', m => { m.type = 'conversion'; }, 'METRIC_TYPE'],
    ['revenue', m => { m.type_params.measure.join_to_timespine = true; }, 'NULL_FILL'],
    ['revenue', m => { m.type_params.measure.fill_nulls_with = 0; }, 'NULL_FILL'],
    ['revenue', m => { m.type_params.future_option = 'x'; }, 'ATTRIBUTE'],
    ['revenue', m => { m.time_granularity = 'month'; }, 'ATTRIBUTE'],
    ['revenue', (m, d) => { d.semantic_models[0].measures[0].non_additive_dimension = { name: 'ordered_at' }; }, 'AGGREGATION'],
    ['revenue', (m, d) => { d.semantic_models[0].measures[0].expr = 'amount * 2'; }, 'EXPRESSION'],
    ['revenue', (m, d) => { d.semantic_models[0].measures[0].agg_time_dimension = 'order_status'; }, 'TIME_FIELD'],
    ['revenue', m => { m.type_params.measure.name = 'missing'; }, 'DEPENDENCY'],
    ['revenue', m => { m.filter = where(status + " = 'a' OR 1 = 1"); }, 'FILTER'],
    ['revenue', m => { m.filter = where("{{ TimeDimension('order__ordered_at', 'day') }} > '2026-01-01'"); }, 'FILTER'],
    ['revenue', m => { m.filter = where(`${status} = 'a'`); m.type_params.measure.filter = where(`${status} = 'b'`); }, 'FILTER'],
    ['revenue', m => { m.filter = where("status = 'paid'"); }, 'FILTER'],
    ['order_count', (m, d, c) => { m.filter = where(`${status} = 'a'`); c.datasets.orders.columns.order_id.nullable = true;
      c.datasets.orders.grain = ['workspace_id', 'workspace_id']; }, null],
    ['revenue_change', m => { m.type_params.metrics[1].offset_to_grain = 'month'; }, 'ATTRIBUTE'],
    ['revenue_change', m => { m.filter = where(`${status} = 'a'`); }, 'FILTER'],
    ['revenue_change', m => { m.type_params.expr = 'revenue - unknown'; }, 'EXPRESSION'],
    ['revenue_mtd', m => { m.type_params.cumulative_type_params.window = { count: 7, granularity: 'day' }; }, 'WINDOW'],
    ['revenue_mtd', m => { m.type_params.fill_nulls_with = 0; }, 'NULL_FILL'],
    ['revenue_mtd', m => { m.type_params.cumulative_type_params.metric = { name: 'revenue', offset_window: { count: 1 } }; },
      'ATTRIBUTE'],
    ['revenue_mtd', (m, d) => {
      // Neither metric names a measure, so nothing says what to accumulate.
      const { type_params } = d.metrics.find(x => x.name === 'revenue');
      type_params.metric_aggregation_params = { semantic_model: 'orders', agg: 'sum', agg_time_dimension: 'ordered_at' };
      type_params.expr = 'amount';
      type_params.measure = m.type_params.measure = null;
    }, 'DEPENDENCY'],
    ['paid_share', m => { m.type_params.fill_nulls_with = 0; }, 'NULL_FILL'],
    ['paid_share', m => { m.type_params.join_to_timespine = true; }, 'NULL_FILL'],
    ['paid_share', m => { m.type_params.future_option = 'x'; }, 'ATTRIBUTE'],
    ['revenue_change', m => { m.type_params.join_to_timespine = true; }, 'NULL_FILL'],
    ['net', (m, d, c) => { c.metrics.net.unit = 'EUR'; }, 'REGISTRATION'],
    ['net', (m, d) => { d.metrics.find(x => x.name === 'revenue').type = 'conversion'; }, 'DEPENDENCY'],
  ]) {
    if (reason === null) assert.throws(() => changed(name, change), { code: 'INVALID_CONTEXT' });
    else assert.deepEqual(outcome(changed(name, change)), rejected(reason), name + ' ' + change);
  }
  for (const [text, filter] of [["!= 'a''b'", { op: 'neq', value: "a'b" }], ['IS NOT NULL', { op: 'not_null' }],
    ['is null', { op: 'is_null' }], ['>= 5', { op: 'gte', value: '5' }]]) {
    const document = structuredClone(manifest);
    document.metrics[0].filter = where(`${status} ${text}`);
    assert.deepEqual(importSemanticModel(document, context).drafts[0].metrics.revenue.filter, { column: 'status', ...filter });
  }
  const last = changed('revenue_mtd', m => { m.type_params.cumulative_type_params.period_agg = 'last'; });
  assert.equal('notes' in last, false);
  for (const [granularity, expected] of [['hour', ['converted', undefined, ['DAY_BUCKETS']]],
    ['fiscal_week', ['unsupported', 'ATTRIBUTE', undefined]]]) {
    const document = structuredClone(manifest);
    document.semantic_models[0].dimensions[0].type_params.time_granularity = granularity;
    const { report } = importSemanticModel(document, context);
    const { status, reason, notes } = report.find(entry => entry.name === 'ordered_at');
    assert.deepEqual([status, reason, notes], expected);
  }
});

test('a refused object leaves nothing behind in the draft', () => {
  const document = structuredClone(manifest);
  // The month bucket of ordered_at needs a name that is already taken.
  document.semantic_models[0].dimensions.unshift({ name: 'ordered_at__month', type: 'categorical', expr: 'status' });
  const taken = importSemanticModel(document, context);
  assert.deepEqual(outcome(find(taken, 'ordered_at', 'dimension')), rejected('NAME'));
  assert.deepEqual(Object.keys(taken.drafts[0].dimensions), ['ordered_at__month', 'order_status', 'customer__region']);
  const generated = name => Object.keys(importSemanticModel(document, context).drafts[0].metrics).includes(name);
  assert.equal(generated('revenue_prior_1_year'), true);
  document.metrics.find(metric => metric.name === 'revenue_change').type_params.expr = 'revenue - unknown';
  assert.equal(generated('revenue_prior_1_year'), false);
  const linked = structuredClone(osi);
  linked.semantic_model[0].relationships[0].from_columns = ['a+b'];
  const { name } = linked.semantic_model[0].relationships[0];
  assert.deepEqual(outcome(find(importSemanticModel(linked, context), name, 'relationship')), rejected('RELATIONSHIP'));
});

test('Ossie expressions convert only recognized aggregates of one column', () => {
  const count = { aggregation: 'count' };
  for (const [text, definition] of [
    ['SUM(orders.amount)', { aggregation: 'sum', column: 'amount' }], ['avg( amount )', { aggregation: 'avg', column: 'amount' }],
    ['COUNT(orders.order_id)', count], ['COUNT(DISTINCT orders.customer_id)', { aggregation: 'count_distinct', column: 'customer_id' }],
    ['COUNT(orders.customer_id)', { ...count, filter: { column: 'customer_id', op: 'not_null' } }],
    ['SUM(orders.amount) / NULLIF(SUM(orders.quantity), 0)',
      { aggregation: 'ratio_of_sums', numerator: 'amount', denominator: 'quantity' }],
  ]) {
    const entry = expression(text, model => { model.datasets[0].fields.push({ name: 'amount',
      expression: { dialects: [{ dialect: 'ANSI_SQL', expression: 'amount' }] } }); });
    assert.deepEqual(outcome(entry), converted, text);
    assert.deepEqual(entry.definition, { version: 1, unit: 'USD', ...definition });
  }
  for (const text of ['', 'COUNT(*)', 'SUM(1)', 'amount', 'SUM(amount) OVER ()', 'SUM(DISTINCT orders.amount)', 'MEDIAN(amount)',
    'SUM(orders.amount) - SUM(orders.amount)', 'SUM(orders.amount); DROP TABLE orders', 'SUM(orders.amount) -- x',
    'SUM(missing.amount)', 'SUM((SELECT 1))', 'SUM(orders.amount) / COUNT(orders.order_id)', 'SUM(orders.big)']) {
    assert.deepEqual(outcome(expression(text)), rejected('EXPRESSION'), text);
  }
  const renamed = model => { model.datasets[0].fields.push({ name: 'quantity_sold',
    expression: { dialects: [{ dialect: 'ANSI_SQL', expression: 'quantity' }] } }); };
  assert.equal(expression('SUM(orders.quantity_sold)', renamed).definition.column, 'quantity');
  const shadowed = model => { model.datasets[0].fields.push({ name: 'amount',
    expression: { dialects: [{ dialect: 'ANSI_SQL', expression: 'quantity' }] } }); };
  assert.deepEqual(outcome(expression('SUM(orders.amount)', shadowed)), rejected('EXPRESSION'));
  assert.equal(expression('SUM(orders.amount)', model => { model.metrics[0].filter = 'x'; }).reason, 'ATTRIBUTE');
  const single = model => { model.datasets.pop(); model.relationships = []; };
  assert.deepEqual(expression('COUNT(*)', single).definition, { version: 1, unit: 'USD', aggregation: 'count' });
});

test('text is kept within the catalog limits and source SQL never reaches a draft', () => {
  const document = structuredClone(osi);
  const [model] = document.semantic_model;
  const planted = 'SUM(orders.amount) /* DROP TABLE orders */';
  model.metrics[1].expression.dialects[0].expression = planted;
  model.metrics[0].ai_context = { synonyms: ['sales', 'turnover'] };
  model.metrics[2].description = 'x'.repeat(2000);
  model.metrics[2].ai_context = { synonyms: Array(9).fill('s') };
  const result = importSemanticModel(document, context);
  assert.doesNotMatch(JSON.stringify(result), /DROP TABLE|CASE WHEN/);
  assert.deepEqual(result.drafts[0].metrics.revenue.synonyms, ['sales', 'turnover']);
  assert.deepEqual(find(result, 'buyers').notes, ['DESCRIPTION_OMITTED', 'SYNONYMS_OMITTED']);
});

test('hostile, cyclic and oversized documents fail within fixed limits', () => {
  const broken = (document, code = 'INVALID_DEFINITION') =>
    assert.throws(() => importSemanticModel(document, context), { code });
  let deep = {};
  for (let i = 0; i < 100; i++) deep = { deep };
  const cyclic = structuredClone(manifest);
  cyclic.self = cyclic;
  const many = { ...manifest, metrics: Array.from({ length: 1001 }, (_, i) => ({ ...manifest.metrics[0], name: 'm' + i })) };
  const twice = { ...manifest, metrics: [manifest.metrics[0], manifest.metrics[0]] };
  for (const document of [null, [], 'x', {}, { ...manifest, deep }, cyclic, many, twice, { ...manifest, metrics: {} },
    { ...manifest, metrics: [null] }, { ...manifest, metrics: [{ name: 'x' }] }, { ...osi, semantic_model: [{ datasets: 1 }] },
    { ...manifest, semantic_models: [{ name: 'a\0b' }] }]) broken(document);

  const derived = (name, input) => ({ name, type: 'derived', type_params: { expr: input, metrics: [{ name: input }] } });
  const loop = { ...manifest, metrics: [manifest.metrics[0], derived('a', 'b'), derived('b', 'a'), derived('c', 'c')] };
  const given = { ...context, metrics: { ...context.metrics, a: { unit: 'x' }, b: { unit: 'x' }, c: { unit: 'x' } } };
  const result = importSemanticModel(loop, given);
  for (const name of ['a', 'b', 'c']) assert.deepEqual(outcome(find(result, name)), rejected('DEPENDENCY'));
  assert.deepEqual(Object.keys(result.drafts[0].metrics), ['revenue']);

  const hostile = JSON.parse(JSON.stringify(osi).replaceAll('"revenue"', '"__proto__"'));
  const named = importSemanticModel(hostile, context);
  assert.deepEqual(outcome(find(named, '__proto__')), ['needs_input', 'CONTEXT']);
  assert.equal({}.unit, undefined);
  const start = performance.now();
  expression('SUM(' + '('.repeat(50_000));
  expression('a'.repeat(200_000));
  expression('SUM( '.repeat(20_000));
  assert.ok(performance.now() - start < 2000);
});
