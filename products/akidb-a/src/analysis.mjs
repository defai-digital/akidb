// Licensed under the Apache License, Version 2.0.

import { check } from './contract.mjs';
import { catalogPlan, validLiteral } from './catalog.mjs';
import { catalogQuery } from './catalog-query.mjs';
import { executePlan } from './execution.mjs';

const valid = condition => check(condition, 'INVALID_RESULT');
const isCount = value => typeof value === 'bigint' && value >= 0n;
const isRatio = m => m.aggregation === 'ratio_of_sums' || m.aggregation === 'avg';
const isCounter = m => m.aggregation === 'count' || m.aggregation === 'count_distinct';

// DuckDB renders DECIMAL(p,p) as .5000 or -.5000. Restore the leading
// zero only for that exact result type. Do not rewrite text or caller input.
function decimalResult(value, type) {
  if (typeof value !== 'string' || !/^-?\./.test(value)) return value;
  const point = value.indexOf('.');
  const scale = value.length - point - 1;
  if (type !== `DECIMAL(${scale},${scale})`) return value;
  return point ? '-0' + value.slice(1) : '0' + value;
}

function dimensionValue(value, type, nullable = true) {
  value = decimalResult(value, type);
  valid((nullable && value === null) || validLiteral(type, value));
  return value;
}

function validateRows(raw, limit) {
  valid(Array.isArray(raw) && raw.length > 0);
  const count = raw[0]?.output_rows;
  valid(isCount(count));
  for (const row of raw) {
    valid(row && row.output_rows === count &&
      [row.valid_source, row.valid_grain, row.valid_relationships].every(v => typeof v === 'boolean'));
    check(row.valid_source, 'INVALID_SOURCE');
    check(row.valid_grain, 'INVALID_GRAIN');
    check(row.valid_relationships, 'INVALID_RELATIONSHIP');
  }
  check(count <= BigInt(limit), 'LIMIT_EXCEEDED');
  valid(raw.length === (Number(count) || 1));
  return count === 0n ? [] : raw;
}

function metricColumn(model, key) {
  const metric = model.metrics[key];
  const { aggregation, version, unit } = metric;
  const column = { name: key, version, aggregation, unit, nullable: !isCounter(metric) };
  if (isCounter(metric)) return { ...column, type: 'BIGINT' };
  if (isRatio(metric)) return { ...column, type: 'DECIMAL', scale: 8, rounding: 'half_even' };
  let { type } = model.columns[metric.column];
  if (aggregation === 'sum') {
    type = type.startsWith('DECIMAL') ? type.replace(/^DECIMAL\(\d+/, 'DECIMAL(38') : 'HUGEINT';
  }
  return { ...column, type };
}

// Decimal division in DuckDB produces a floating-point value. Read the two
// exact aggregates instead. Rank fractions before rounding ties to even.
function fraction(text) {
  valid(typeof text === 'string' && /^-?(0|[1-9]\d{0,38})(?:\.\d{1,38})?$/.test(text));
  const [integer, digits = ''] = text.split('.');
  return [BigInt(integer + digits), 10n ** BigInt(digits.length)];
}

function decimal8([n, d]) {
  const scaled = (n < 0n ? -n : n) * 100_000_000n;
  let units = scaled / d;
  const twice = (scaled % d) * 2n;
  if (twice > d || (twice === d && units % 2n)) units++;
  const digits = String(units).padStart(9, '0');
  return (n < 0n && units ? '-' : '') + digits.slice(0, -8) + '.' + digits.slice(-8);
}

function measure(model, column, row, index) {
  const metric = model.metrics[column.name];
  const type = isRatio(column) ? model.columns[metric.numerator ?? metric.column].type : column.type;
  const value = decimalResult(row[`m${index}_0`], type);
  valid(column.nullable || value !== null);
  const a = value === null ? null : fraction(value);
  if (!isRatio(column)) {
    if (isCounter(column)) valid(a[0] >= 0n && a[1] === 1n && a[0] <= 9223372036854775807n);
    else if (value !== null && column.type !== 'HUGEINT') valid(validLiteral(column.type, value));
    else if (a) valid(a[1] === 1n && BigInt.asIntN(128, a[0]) === a[0]);
    return { value, rank: a };
  }
  const divisor = decimalResult(row[`m${index}_1`], model.columns[metric.denominator]?.type);
  const b = divisor === null ? null : fraction(divisor);
  if (column.aggregation === 'avg') valid(b && b[1] === 1n && b[0] >= 0n && (b[0] === 0n) === !a);
  if (!a || !b || !b[0]) return { value: null, rank: null };
  const sign = b[0] < 0n ? -1n : 1n;
  const rank = [sign * a[0] * b[1], sign * a[1] * b[0]];
  return { value: decimal8(rank), rank };
}

// The owner orders the rows by typed, binary dimension keys. Stable sort
// preserves that tie-break even for values too close to distinguish as doubles.
function descending({ rank: a }, { rank: b }) {
  if (!a || !b) return Number(!a) - Number(!b);
  const difference = a[0] * b[1] - b[0] * a[1];
  return difference > 0n ? -1 : difference < 0n ? 1 : 0;
}

function analyzeResult(model, plan, access, raw) {
  const groups = validateRows(raw, plan.top_k ? access.maxGroups : plan.budget.max_rows);
  const totals = plan.grouping !== 'detail';
  if (!plan.group_by.length) valid(groups.length === 1);
  const dimensions = plan.group_by.map(name => {
    const { version, type, nullable, unit, bucket } = model.dimensions[name];
    return { name, version, type, nullable: nullable || totals,
      ...(unit && { unit }), ...(bucket && { bucket, timezone: 'UTC' }) };
  });
  const metrics = plan.metrics.map(name => metricColumn(model, name));
  const seen = new Set();
  const all = (1n << BigInt(dimensions.length)) - 1n;
  let grand = false;
  const answers = groups.map(group => {
    const level = group.level_id;
    valid(isCount(level) && level <= all && (totals || !level));
    if (plan.grouping === 'rollup') valid((level & (level + 1n)) === 0n);
    if (level === all) grand = true;
    const row = {};
    for (const [i, key] of plan.group_by.entries()) {
      const total = (level >> BigInt(dimensions.length - i - 1)) & 1n;
      const dimension = model.dimensions[key];
      const value = group['d' + i];
      if (total) valid(value === null);
      row[key] = dimensionValue(value, dimension.type, dimension.nullable || !!total);
    }
    if (totals) row.grouping_id = String(level);
    const identity = JSON.stringify(row);
    valid(!seen.has(identity));
    seen.add(identity);
    let rank;
    for (const [i, metric] of metrics.entries()) {
      const answer = measure(model, metric, group, i);
      row[metric.name] = answer.value;
      if (plan.top_k?.metric === metric.name) rank = answer.rank;
    }
    return { row, rank };
  });
  if (totals) valid(grand);
  if (plan.top_k) answers.sort(descending);
  const rows = answers.slice(0, plan.top_k?.limit ?? answers.length).map(item => item.row);
  const levels = totals ? [{ name: 'grouping_id', type: 'BIGINT', nullable: false }] : [];
  return { schema: [...dimensions, ...levels, ...metrics], rows, method: 'exact_aggregation',
    groups_evaluated: groups.length, warnings: rows.length ? [] : ['EMPTY_POPULATION'] };
}

function profileResult(model, plan, raw) {
  const groups = validateRows(raw, plan.budget.max_rows);
  const { type, nullable } = model.dimensions[plan.field];
  const { population_size: size, missing, distinct_values: distinct, minimum, maximum } = raw[0];
  valid([size, missing, distinct].every(isCount) && missing <= size);
  const observed = size > missing;
  const range = observed ? {
    min: dimensionValue(minimum, type, false), max: dimensionValue(maximum, type, false),
  } : null;
  if (!observed) valid(minimum === null && maximum === null);
  const quantiles = observed && !['VARCHAR', 'BOOLEAN'].includes(type) ? {
    method: 'nearest_rank', p25: dimensionValue(raw[0].p25, type, false),
    p50: dimensionValue(raw[0].p50, type, false), p75: dimensionValue(raw[0].p75, type, false),
  } : null;
  const seen = new Set();
  let total = 0n;
  const rows = groups.map(group => {
    const { frequency } = group;
    const value = dimensionValue(group.value, type, nullable);
    valid(!seen.has(value) && isCount(frequency) && frequency > 0n);
    seen.add(value);
    total += frequency;
    if (value === null) valid(frequency === missing);
    return { value, frequency: String(frequency) };
  });
  valid(total === size && seen.has(null) === (missing > 0n) &&
    BigInt(rows.length) === distinct + (missing > 0n ? 1n : 0n));
  const warnings = !size ? ['EMPTY_POPULATION'] : !observed ? ['ALL_MISSING'] : [];
  return { method: 'exact_frequency_table', warnings, rows,
    schema: [{ name: 'value', type, nullable }, { name: 'frequency', type: 'BIGINT', nullable: false }],
    profile: { field: plan.field, sampled: false, row_count: String(size), missing: String(missing),
      distinct: String(distinct), range, quantiles } };
}

async function run(model, request, host, profile) {
  const start = performance.now();
  const { plan, publicPlan, authorize } = catalogPlan(model, request, profile);
  return executePlan({
    start, plan, publicPlan, host, operation: profile ? 'profile' : 'analyze', catalog: model,
    authorize,
    async compute(access, read) {
      const raw = await read(catalogQuery(model, plan, access));
      return profile ? profileResult(model, plan, raw) : analyzeResult(model, plan, access, raw);
    },
  });
}

export function analyze(model, request, host) {
  return run(model, request, host, false);
}

export function profileDataset(model, request, host) {
  return run(model, request, host, true);
}
