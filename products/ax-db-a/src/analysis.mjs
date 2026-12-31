// Licensed under the Apache License, Version 2.0.

import { check } from './contract.mjs';
import { catalogPlan, validLiteral } from './catalog.mjs';
import { catalogQuery, validateIntegrity } from './catalog-query.mjs';
import { executePlan } from './execution.mjs';
import { compiledMetric, evaluate, isCounter, leafType } from './metrics.mjs';
import { chooseRollup } from './rollup.mjs';

const valid = condition => check(condition, 'INVALID_RESULT');
const isCount = value => typeof value === 'bigint' && value >= 0n && value <= 9223372036854775807n;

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
    valid(row?.output_rows === count);
    validateIntegrity(row);
  }
  check(count <= BigInt(limit), 'LIMIT_EXCEEDED');
  valid(raw.length === (Number(count) || 1));
  return count === 0n ? [] : raw;
}

export function metricColumn(model, name) {
  const { aggregation, version, unit } = model.metrics[name];
  const { fraction, counter, shifted, leaves } = compiledMetric(model, name);
  // A prior bucket such as 29 February may not exist, even for a count.
  const column = { name, version, aggregation, unit, nullable: !counter || shifted };
  if (fraction) return { ...column, type: 'DECIMAL', scale: 8, rounding: 'half_even' };
  return { ...column, type: leafType(model, leaves[0]) };
}

// Decimal division in DuckDB produces a floating-point value. Read the two
// exact aggregates instead. Rank fractions before rounding ties to even.
function pair(text) {
  valid(typeof text === 'string' && /^-?(0|[1-9]\d{0,38})(?:\.\d{1,38})?$/.test(text));
  const [integer, digits = ''] = text.split('.');
  return [BigInt(integer + digits), 10n ** BigInt(digits.length)];
}

export function decimal8([n, d]) {
  const scaled = (n < 0n ? -n : n) * 100_000_000n;
  let units = scaled / d;
  const twice = (scaled % d) * 2n;
  if (twice > d || (twice === d && units % 2n)) units++;
  const digits = String(units).padStart(9, '0');
  return (n < 0n && units ? '-' : '') + digits.slice(0, -8) + '.' + digits.slice(-8);
}

function aggregate(model, leaf, text) {
  const type = leafType(model, leaf);
  const value = decimalResult(text, type);
  if (value === null) {
    valid(!isCounter(leaf.fn) || leaf.frame.offset);
    return { value, rank: null };
  }
  const rank = pair(value);
  if (isCounter(leaf.fn)) valid(rank[0] >= 0n && rank[1] === 1n && rank[0] <= 9223372036854775807n);
  else if (type === 'HUGEINT') valid(rank[1] === 1n && BigInt.asIntN(128, rank[0]) === rank[0]);
  else valid(validLiteral(type, value));
  return { value, rank };
}

function measure(model, column, row, index, ratioComponents) {
  const { node, leaves, fraction } = compiledMetric(model, column.name);
  const values = leaves.map((leaf, j) => aggregate(model, leaf, row[`m${index}_${j}`]));
  if (!fraction) return values[0];
  if (column.aggregation === 'avg') valid((values[1].rank[0] === 0n) === (values[0].rank === null));
  const rank = evaluate(node, values.map(v => v.rank));
  const value = rank && decimal8(rank);
  if (!ratioComponents) return { value, rank };
  return { value, rank, components: { numerator: values[0].value, denominator: values[1].value } };
}

// The owner orders the rows by typed, binary dimension keys. Stable sort
// preserves that tie-break even for values too close to distinguish as doubles.
function descending({ rank: a }, { rank: b }) {
  if (!a || !b) return Number(!a) - Number(!b);
  const difference = a[0] * b[1] - b[0] * a[1];
  return difference > 0n ? -1 : difference < 0n ? 1 : 0;
}

function analyzeResult(model, plan, access, raw, ratioComponents) {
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
    let components;
    for (const [i, metric] of metrics.entries()) {
      const answer = measure(model, metric, group, i, ratioComponents);
      row[metric.name] = answer.value;
      if (plan.top_k?.metric === metric.name) rank = answer.rank;
      if (ratioComponents) components = answer.components;
    }
    return ratioComponents ? { row, rank, components } : { row, rank };
  });
  if (totals) valid(grand);
  if (plan.top_k) answers.sort(descending);
  const selected = answers.slice(0, plan.top_k?.limit ?? answers.length);
  const rows = selected.map(item => item.row);
  const levels = totals ? [{ name: 'grouping_id', type: 'BIGINT', nullable: false }] : [];
  return { schema: [...dimensions, ...levels, ...metrics], rows, method: 'exact_aggregation',
    groups_evaluated: groups.length, warnings: [...access.warnings, ...(rows.length ? [] : ['EMPTY_POPULATION'])],
    ...(ratioComponents && { ratio_components: selected.map(item => item.components) }) };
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

// Facts stay authoritative. A missing or damaged rollup costs time only.
const recoverable = ['EXECUTION_FAILED', 'INVALID_SOURCE', 'INVALID_RESULT'];

async function readRollup(model, plan, access, read, ratioComponents) {
  const { source, rollup, version, reason } = access.rollup;
  if (!source) return { reason };
  try {
    const raw = await read(catalogQuery(model, plan, access, { rollup: source }));
    return { ...analyzeResult(model, plan, access, raw, ratioComponents), acceleration: { rollup, version } };
  } catch (error) {
    if (!recoverable.includes(error?.code)) throw error;
    return { reason: 'UNAVAILABLE' };
  }
}

async function readFacts(model, plan, access, read, ratioComponents) {
  const { checks } = access;
  const query = catalogQuery(model, plan, access, checks);
  if (checks?.verified.size) query.meaning = catalogQuery(model, plan, access).sql;
  const raw = await read(query);
  const result = plan.field ? profileResult(model, plan, raw) : analyzeResult(model, plan, access, raw, ratioComponents);
  checks?.pass();
  return result;
}

async function run(model, request, host, profile, ratioComponents = false) {
  const start = performance.now();
  const { plan, publicPlan, authorize } = catalogPlan(model, request, profile);
  if (ratioComponents) {
    check(plan.grouping === 'detail' && plan.metrics.length === 1 &&
      model.metrics[plan.metrics[0]].aggregation === 'ratio_of_sums');
  }
  return executePlan({
    start, plan, publicPlan, host, operation: profile ? 'profile' : 'analyze', catalog: model,
    authorize(_, grant) {
      const access = authorize(_, grant);
      return profile ? access : { ...access, rollup: chooseRollup(model, plan, access, grant) };
    },
    async compute(access, read) {
      if (!access.rollup) return readFacts(model, plan, access, read, ratioComponents);
      const { reason, ...answer } = await readRollup(model, plan, access, read, ratioComponents);
      if (!reason) return answer;
      return { ...await readFacts(model, plan, access, read, ratioComponents),
        acceleration: { rollup: null, reason } };
    },
  });
}

export function analyze(model, request, host) {
  return run(model, request, host, false);
}

// Diagnosis can use the validated leaves from the same authorized query.
export function analyzeRatioComponents(model, request, host) {
  return run(model, request, host, false, true);
}

export function profileDataset(model, request, host) {
  return run(model, request, host, true);
}
