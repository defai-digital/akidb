// Licensed under the Apache License, Version 2.0.

import { check, fields, positive } from './contract.mjs';

const MAX_DEPTH = 8;
const MAX_LEAVES = 16;
const ranks = { day: 0, month: 1, quarter: 2, year: 3 };
const has = (object, key) => Object.hasOwn(object, key);
const compiled = new WeakMap();

export const isFraction = aggregation => ['avg', 'ratio_of_sums', 'ratio', 'derived'].includes(aggregation);
export const isCounter = aggregation => aggregation === 'count' || aggregation === 'count_distinct';
const isWindow = aggregation => aggregation === 'cumulative' || aggregation === 'prior_period';

function reference(input) {
  fields(input, ['metric', 'version']);
  check(typeof input.metric === 'string' && positive(input.version));
  return { metric: input.metric, version: input.version };
}

function expression(input, depth = 1) {
  check(depth <= MAX_DEPTH);
  if (input && typeof input === 'object' && has(input, 'op')) {
    fields(input, ['op', 'left', 'right']);
    const { op } = input;
    check(['add', 'subtract', 'multiply', 'divide'].includes(op));
    return { op, left: expression(input.left, depth + 1), right: expression(input.right, depth + 1) };
  }
  return reference(input);
}

/** Copy the parts of a composite definition. References resolve once every metric is known. */
export function compositeOf(input, part) {
  const { aggregation } = input;
  const keys = { ratio: ['numerator', 'denominator'], derived: ['expression'],
    cumulative: ['base', 'window'], prior_period: ['base', 'offset'] };
  if (!has(keys, aggregation)) return;
  fields(input, ['version', 'aggregation', 'unit', ...keys[aggregation]], ['description', 'synonyms']);
  if (aggregation === 'ratio') {
    return { numerator: part(input.numerator), denominator: part(input.denominator) };
  }
  if (aggregation === 'derived') return { expression: expression(input.expression) };
  const base = reference(input.base);
  if (aggregation === 'prior_period') {
    fields(input.offset, ['unit', 'count']);
    const { unit, count } = input.offset;
    check(['bucket', 'year'].includes(unit) && positive(count) && count <= (unit === 'year' ? 100 : 366));
    return { base, offset: { unit, count } };
  }
  if (has(input.window ?? {}, 'trailing')) {
    fields(input.window, ['trailing']);
    const { trailing } = input.window;
    check(positive(trailing) && trailing >= 2 && trailing <= 366);
    return { base, window: { trailing } };
  }
  fields(input.window, ['to_date']);
  check(['month', 'quarter', 'year'].includes(input.window.to_date));
  return { base, window: { to_date: input.window.to_date } };
}

// Reduce every metric to exact arithmetic over a few SQL aggregates. A frame
// moves an aggregate to other whole buckets. Registration proves that all
// references exist at the pinned version, terminate and have coherent units.
export function compileMetrics(model) {
  const { metrics } = model;
  function resolve({ metric, version }, frame, depth) {
    check(depth <= MAX_DEPTH && has(metrics, metric) && metrics[metric].version === version);
    return expand(metric, frame, depth + 1);
  }
  function combine(op, left, right) {
    const leaves = [...left.leaves, ...right.leaves];
    check(leaves.length <= MAX_LEAVES);
    const shift = node => node.op
      ? { op: node.op, left: shift(node.left), right: shift(node.right) }
      : { leaf: node.leaf + left.leaves.length };
    const additive = op === 'add' || op === 'subtract';
    if (additive) check(left.unit === right.unit);
    return { node: { op, left: left.node, right: shift(right.node) }, leaves,
      unit: additive ? left.unit : `(${left.unit}) ${op} (${right.unit})`, compound: !additive,
      inputs: new Set([...left.inputs, ...right.inputs]) };
  }
  function walk(tree, frame, depth) {
    return tree.op ? combine(tree.op, walk(tree.left, frame, depth), walk(tree.right, frame, depth))
      : resolve(tree, frame, depth);
  }
  function expand(name, frame, depth) {
    check(depth <= MAX_DEPTH);
    const metric = metrics[name];
    const { aggregation, unit, column } = metric;
    const leaf = (fn, key, filter = metric.filter) =>
      ({ node: { leaf: 0 }, leaves: [{ fn, ...(key && { column: key }), ...(filter && { filter }), frame }],
        unit, inputs: new Set() });
    let result;
    if (aggregation === 'derived') {
      result = walk(metric.expression, frame, depth);
      // Products and quotients can be given any unit. Sums keep their operands' unit.
      check(result.compound || result.unit === unit);
    } else if (isWindow(aggregation)) {
      const { window, offset } = metric;
      // Only a window inside an offset is meaningful, such as last year's month to date.
      check(!frame.window && !(offset && frame.offset));
      result = resolve(metric.base, window ? { ...frame, window } : { ...frame, offset }, depth);
      check(result.unit === unit);
    } else if (aggregation === 'ratio') {
      const { numerator: a, denominator: b } = metric;
      result = combine('divide', leaf(a.aggregation, a.column, a.filter), leaf(b.aggregation, b.column, b.filter));
    } else if (aggregation === 'ratio_of_sums') {
      result = combine('divide', leaf('sum', metric.numerator), leaf('sum', metric.denominator));
    } else if (aggregation === 'avg') {
      result = combine('divide', leaf('sum', column), leaf('count', column));
    } else result = leaf(aggregation, column);
    return { ...result, unit, compound: false, inputs: new Set([...result.inputs, name]) };
  }
  function origin(name) {
    const metric = metrics[name];
    return isWindow(metric.aggregation) ? origin(metric.base.metric) : name;
  }
  const plans = new Map();
  for (const name of Object.keys(metrics)) {
    const { node, leaves, inputs } = expand(name, {}, 1);
    inputs.delete(name);
    const base = metrics[origin(name)];
    plans.set(name, {
      node, leaves, inputs: [...inputs], base,
      fraction: isFraction(base.aggregation), counter: isCounter(base.aggregation),
      windowed: leaves.some(({ frame }) => frame.window || frame.offset),
      shifted: leaves.some(({ frame }) => frame.offset),
    });
  }
  compiled.set(model, plans);
}

export const compiledMetric = (model, name) => compiled.get(model).get(name);

/** The exact DuckDB type of one aggregate before its text conversion. */
export function leafType(model, { fn, column }) {
  if (isCounter(fn)) return 'BIGINT';
  const { type } = model.columns[column];
  if (fn !== 'sum') return type;
  return type.startsWith('DECIMAL') ? type.replace(/^DECIMAL\(\d+/, 'DECIMAL(38') : 'HUGEINT';
}

/** Return the shared time dimension when a plan needs facts outside its own buckets. */
export function windowOf(model, plan) {
  const frames = plan.metrics.flatMap(name => compiledMetric(model, name).leaves.map(leaf => leaf.frame));
  if (!frames.some(frame => frame.window || frame.offset)) return;
  const onTime = key => {
    const d = model.dimensions[key];
    return !d.relationship && d.column === model.time_field;
  };
  const keys = plan.group_by.filter(onTime);
  check(plan.grouping === 'detail' && plan.period && keys.length === 1);
  // A time filter would silently hide part of a window or a prior period.
  check(!plan.filters.some(filter => onTime(filter.dimension)));
  const { bucket } = model.dimensions[keys[0]];
  check(bucket);
  const { start, end_exclusive } = plan.period;
  check([start, end_exclusive].every(day => truncate(day, bucket) === day));
  const days = (Date.parse(end_exclusive) - Date.parse(start)) / 86_400_000;
  check(days / { day: 1, week: 7, month: 28, quarter: 90, year: 365 }[bucket] <= 10_000, 'LIMIT_EXCEEDED');
  let lookback = start;
  for (const { window, offset } of frames) {
    check(bucket !== 'week' || (!window?.to_date && offset?.unit !== 'year'));
    check(!window?.to_date || ranks[window.to_date] >= ranks[bucket]);
    let from = start;
    if (offset) from = offset.unit === 'year' ? shift(from, 'year', -offset.count) : shift(from, bucket, -offset.count);
    if (window) from = window.to_date ? truncate(from, window.to_date) : shift(from, bucket, 1 - window.trailing);
    if (from < lookback) lookback = from;
  }
  return { key: keys[0], bucket, lookback };
}

const iso = time => {
  const text = new Date(time).toISOString();
  check(/^\d{4}-/.test(text) && !text.startsWith('0000'));
  return text.slice(0, 10);
};

export function truncate(day, unit) {
  const time = new Date(day + 'T00:00:00Z');
  if (unit === 'week') time.setUTCDate(time.getUTCDate() - (time.getUTCDay() + 6) % 7);
  if (unit !== 'week' && unit !== 'day') time.setUTCDate(1);
  if (unit === 'quarter') time.setUTCMonth(time.getUTCMonth() - time.getUTCMonth() % 3);
  if (unit === 'year') time.setUTCMonth(0);
  return iso(time);
}

// Only day buckets and year offsets can start on a 29 February. Use the
// earlier day for the scan. SQL leaves the missing counterpart NULL.
function shift(day, unit, count) {
  const time = new Date(day + 'T00:00:00Z');
  if (unit === 'day' || unit === 'week') time.setUTCDate(time.getUTCDate() + count * (unit === 'week' ? 7 : 1));
  else {
    const date = time.getUTCDate();
    time.setUTCDate(1);
    time.setUTCMonth(time.getUTCMonth() + count * { month: 1, quarter: 3, year: 12 }[unit]);
    const last = new Date(Date.UTC(2000, time.getUTCMonth() + 1, 0));
    last.setUTCFullYear(time.getUTCFullYear(), time.getUTCMonth() + 1, 0);
    time.setUTCDate(Math.min(date, last.getUTCDate()));
  }
  return iso(time);
}

/** Evaluate reduced signed pairs. NULL and a zero divisor propagate as NULL. */
export function evaluate(node, values) {
  if (!node.op) return values[node.leaf];
  const a = evaluate(node.left, values);
  const b = evaluate(node.right, values);
  if (!a || !b || (node.op === 'divide' && !b[0])) return null;
  switch (node.op) {
    case 'add': return [a[0] * b[1] + b[0] * a[1], a[1] * b[1]];
    case 'subtract': return [a[0] * b[1] - b[0] * a[1], a[1] * b[1]];
    case 'multiply': return [a[0] * b[0], a[1] * b[1]];
    default: return b[0] < 0n ? [-a[0] * b[1], -a[1] * b[0]] : [a[0] * b[1], a[1] * b[0]];
  }
}
