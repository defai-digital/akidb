// Licensed under the Apache License, Version 2.0.

// This adapter knows only the fixed sales schema and primitive operations.
// The capture host supplies a validated goal, the current grant and read.
const dimensions = { day: 'CAST(sold_on AS VARCHAR)', region: 'region', channel: 'channel', product: 'product' };
const aggregations = {
  orders: 'CAST(COUNT(*) AS VARCHAR) AS aggregate_value',
  revenue: 'CAST(SUM(amount) AS VARCHAR) AS aggregate_value',
  unit_price: 'CAST(SUM(amount) AS VARCHAR) AS aggregate_value, CAST(SUM(units) AS VARCHAR) AS aggregate_units',
  distinct_skus: 'CAST(COUNT(DISTINCT product) AS VARCHAR) AS aggregate_value',
};
const cents = /^-?(?:0|[1-9]\d{0,35})\.\d{2}$/;
const integer = /^-?(?:0|[1-9]\d{0,38})$/;
const count = /^(?:0|[1-9]\d{0,18})$/;

function check(condition, code = 'INVALID_REQUEST') {
  if (!condition) throw Object.assign(new Error(code), { code });
}

function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const time = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function permits(allowed, name) {
  return Array.isArray(allowed) && allowed.includes(name);
}

function scopedValues(grant) {
  const { workspace_id, constraints } = grant;
  check(typeof workspace_id === 'string' && workspace_id.length > 0 && Array.isArray(constraints) &&
    constraints.length === 2, 'ACCESS_DENIED');
  const scenario = constraints.find(item => item?.column === 'scenario');
  const included = constraints.find(item => item?.column === 'included');
  check(scenario?.op === 'eq' && typeof scenario.value === 'string' && scenario.value.length > 0 &&
    included?.op === 'eq' && included.value === 'true', 'ACCESS_DENIED');
  return [workspace_id, scenario.value, true];
}

function metricValue(metric, row) {
  const { aggregate_value: amount, aggregate_units: units } = row;
  if (metric === 'orders' || metric === 'distinct_skus') {
    check(typeof amount === 'string' && count.test(amount), 'INVALID_RESULT');
    return amount;
  }
  check(amount === null || (typeof amount === 'string' && cents.test(amount)), 'INVALID_RESULT');
  if (metric === 'revenue') return amount;
  check(units === null || (typeof units === 'string' && integer.test(units)), 'INVALID_RESULT');
  if (amount === null || units === null) return null;

  // The DECIMAL sum is in cents. Scale by another six places and round
  // the exact fraction to even, without DuckDB's floating-point division.
  const numerator = BigInt(amount.replace('.', '')) * 1_000_000n;
  const denominator = BigInt(units);
  if (denominator === 0n) return null;
  const magnitude = numerator < 0n ? -numerator : numerator;
  const divisor = denominator < 0n ? -denominator : denominator;
  let rounded = magnitude / divisor;
  const twiceRemainder = 2n * (magnitude % divisor);
  if (twiceRemainder > divisor || (twiceRemainder === divisor && rounded % 2n !== 0n)) rounded++;
  const digits = String(rounded).padStart(9, '0');
  const sign = rounded !== 0n && (numerator < 0n) !== (denominator < 0n) ? '-' : '';
  return sign + digits.slice(0, -8) + '.' + digits.slice(-8);
}

export async function runB2({ goal, grant, read, signal }, action) {
  check(!signal?.aborted, 'CANCELLED');
  check(action && ['tool', 'window', 'by'].every(key => Object.hasOwn(action, key)) && Object.keys(action).length === 3 &&
    action.tool === 'aggregate' &&
    ['baseline', 'assessment'].includes(action.window) && Array.isArray(action.by) && action.by.length <= 3);
  const by = [...action.by];
  check(new Set(by).size === by.length && by.every(name => typeof name === 'string' && Object.hasOwn(dimensions, name)));
  const { metric } = goal;
  check(goal.dataset === 'validation_sales' && typeof metric === 'string' && Object.hasOwn(aggregations, metric) &&
    permits(grant.metrics, metric), 'ACCESS_DENIED');
  check(by.every(name => permits(grant.dimensions, name) && (name === 'day'
    ? by.length === 1 && goal.time_dimension === 'day' : permits(goal.allowed_dimensions, name))), 'ACCESS_DENIED');
  const period = action.window === 'baseline' ? goal.baseline_period : goal.period;
  check(date(period?.start) && date(period.end_exclusive) && period.start < period.end_exclusive);
  const { max_rows, max_bytes } = grant.budget ?? {};
  check(Number.isSafeInteger(max_rows) && max_rows > 0 && max_rows <= 10_000 &&
    Number.isSafeInteger(max_bytes) && max_bytes > 0 && typeof read === 'function', 'ACCESS_DENIED');

  const columns = by.map(name => dimensions[name] + ' AS "' + name + '"');
  const grouping = by.map(name => dimensions[name]).join(', ');
  const ordering = by.map(name => '"' + name + '" ASC NULLS LAST').join(', ');
  const order = ordering ? 'ORDER BY ' + ordering : '';
  const sql = `WITH scoped AS MATERIALIZED (
    SELECT id, sold_on, region, channel, product, amount, units FROM validation_sales
    WHERE encode(workspace_id) = encode(?::VARCHAR) AND encode(scenario) = encode(?::VARCHAR) AND included = ?::BOOLEAN
  ), integrity AS (
    SELECT COUNT(*) = COUNT(DISTINCT id) AS valid_grain FROM scoped
  ), aggregates AS (
    SELECT ${[...columns, aggregations[metric], 'TRUE AS present'].join(', ')}
    FROM scoped WHERE sold_on >= ?::DATE AND sold_on < ?::DATE
    ${grouping ? 'GROUP BY ' + grouping : ''} ${order} LIMIT ?::BIGINT
  )
  SELECT integrity.valid_grain, aggregates.* FROM integrity LEFT JOIN aggregates ON TRUE ${order}`;
  const bindings = [...scopedValues(grant), period.start, period.end_exclusive, BigInt(max_rows + 1)];
  let raw;
  try {
    raw = await read(sql, bindings, signal);
  } catch (error) {
    check(!signal?.aborted && error?.code !== 'CANCELLED', 'CANCELLED');
    const codes = { DEADLINE: 'TIMEOUT', BUSY: 'OWNER_BUSY', CAPACITY: 'LIMIT_EXCEEDED' };
    check(false, Object.hasOwn(codes, error?.code) ? codes[error.code] : 'EXECUTION_FAILED');
  }
  check(!signal?.aborted, 'CANCELLED');
  check(Array.isArray(raw) && raw.length > 0, 'INVALID_RESULT');
  for (const row of raw) {
    check(typeof row?.valid_grain === 'boolean', 'INVALID_RESULT');
    check(row.valid_grain, 'INVALID_GRAIN');
  }
  check(raw.length <= max_rows, 'LIMIT_EXCEEDED');
  const rows = [];
  for (const row of raw) {
    if (row.present === null && raw.length === 1 && by.length) continue;
    check(row.present === true && by.every(name => row[name] === null || typeof row[name] === 'string'), 'INVALID_RESULT');
    rows.push({ ...Object.fromEntries(by.map(name => [name, row[name]])), [metric]: metricValue(metric, row) });
  }
  const result = { rows };
  check(Buffer.byteLength(JSON.stringify(result)) <= max_bytes, 'LIMIT_EXCEEDED');
  return result;
}
