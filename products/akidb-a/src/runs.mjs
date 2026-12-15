// Licensed under the Apache License, Version 2.0.

import { randomUUID } from 'node:crypto';
import { agentRuns, AnalysisError, check, permit, profilePlan, validate } from './contract.mjs';
import { queryRuns } from './run-query.mjs';

// Round the ratio of exact counts once. Floating point would lose precision
// on counts above 2^53 and can round decimal halfway cases the wrong way.
function successRate(wins, runs) {
  if (runs === 0n) return null;
  const scaled = wins * 100_000_000n;
  let units = scaled / runs;
  const twice = 2n * (scaled % runs);
  if (twice > runs || (twice === runs && units % 2n === 1n)) units++;
  return `${units / 100_000_000n}.${String(units % 100_000_000n).padStart(8, '0')}`;
}

function count(value) {
  check(typeof value === 'bigint' && value >= 0n && value <= 9223372036854775807n, 'INVALID_RESULT');
  return value;
}

function accumulate(plan, raw, groups) {
  const invalid = 'INVALID_RESULT';
  check(Array.isArray(raw) && raw.length > 0 && raw[0], invalid);
  const size = count(raw[0].output_rows);
  check(size <= BigInt(plan.budget.max_rows), 'LIMIT_EXCEEDED');
  check(raw.length === (size === 0n ? 1 : Number(size)), invalid);

  const dimensions = plan.group_by;
  const grand = (1 << dimensions.length) - 1;
  const keys = new Set();
  let hasTotal = false;
  for (const row of raw) {
    check(row && row.output_rows === size, invalid);
    check(row.valid_schema === true && count(row.invalid) === 0n, 'INVALID_SOURCE');
    check(count(row.conflicts) === 0n, 'CONFLICTING_REVISION');
    // Even when grouping returns no facts, the LEFT JOIN carries one
    // integrity record. Never drop a conflict just because the chart is empty.
    if (size === 0n) {
      check(dimensions.length && !plan.rollup && row.level_id === null &&
        row.wins === null && row.runs === null, invalid);
      continue;
    }
    const level = Number(count(row.level_id));
    check(level === 0 || (plan.rollup && level <= grand && (level & (level + 1)) === 0), invalid);
    const wins = count(row.wins);
    const runs = count(row.runs);
    check(wins <= runs && (runs > 0n || level === grand), invalid);
    if (level === grand) hasTotal = true;
    const record = {};
    for (const [i, key] of dimensions.entries()) {
      const value = row[key];
      const rolled = level & (1 << (dimensions.length - 1 - i));
      check(rolled ? value === null : key === 'day' ? typeof value === 'string' :
        value === null || typeof value === 'string', invalid);
      record[key] = value;
    }
    if (plan.rollup) record.grouping_id = String(level);
    const key = JSON.stringify(record);
    check(!keys.has(key), invalid);
    keys.add(key);
    const previous = groups.get(key);
    if (previous) {
      previous.wins = count(previous.wins + wins);
      previous.runs = count(previous.runs + runs);
    } else {
      check(groups.size < plan.budget.max_rows, 'LIMIT_EXCEEDED');
      groups.set(key, { record, level, wins, runs });
    }
  }
  check(hasTotal === (plan.rollup || !dimensions.length), invalid);
}

function finalize(plan, groups, partitions) {
  const ordered = Array.from(groups.values());
  // Restore DuckDB's binary order with NULLS LAST after merging batches.
  if (partitions > 1) ordered.sort((a, b) => {
    if (a.level !== b.level) return a.level - b.level;
    for (const key of plan.group_by) {
      const x = a.record[key];
      const y = b.record[key];
      if (x === y) continue;
      if (x === null) return 1;
      if (y === null) return -1;
      return Buffer.compare(Buffer.from(x), Buffer.from(y));
    }
    return 0;
  });
  return ordered.map(({ record, wins, runs }) => {
    for (const metric of plan.metrics) {
      record[metric] = metric === 'run_count' ? String(runs) : successRate(wins, runs);
    }
    return record;
  });
}

function schema(plan) {
  const columns = plan.group_by.map(name => ({
    name, type: name === 'day' ? 'DATE' : 'VARCHAR', nullable: plan.rollup || name !== 'day',
  }));
  if (plan.rollup) columns.push({ name: 'grouping_id', type: 'BIGINT', nullable: false });
  for (const name of plan.metrics) {
    const { version, type, unit, nullable, aggregation } = agentRuns.metrics[name];
    columns.push({ name, version, type, unit, nullable, aggregation });
  }
  return columns;
}

// Distribution rows already contain exact counts for every permitted key.
// Derive discrete day quantiles from cumulative counts without expanding runs.
function profile(field, rows, warnings) {
  let missing = 0n;
  let total = 0n;
  let distinct = 0;
  for (const row of rows) {
    const n = BigInt(row.run_count);
    total += n;
    if (row[field] === null) missing += n;
    else distinct++;
  }
  if (total === 0n) warnings.push('NO_ELIGIBLE_RUNS');
  else if (!distinct) warnings.push('ALL_VALUES_MISSING');
  const summary = {
    field, method: 'exact_frequency_table', sampled: false,
    run_count: String(count(total)), missing: String(missing), distinct: String(distinct),
    range: null, quantiles: null,
  };
  if (field === 'day' && distinct) {
    const quartile = k => {
      let cumulative = 0n;
      for (const row of rows) {
        cumulative += BigInt(row.run_count);
        if (4n * cumulative >= k * total) return row.day;
      }
    };
    summary.range = { min: rows[0].day, max: rows.at(-1).day };
    summary.quantiles = { method: 'nearest_rank', p25: quartile(1n), p50: quartile(2n), p75: quartile(3n) };
  }
  return summary;
}

async function executeRuns(request, host, operation) {
  const start = performance.now();
  const plan = operation === 'profile' ? profilePlan(request) : validate(request);
  check(typeof host?.authorize === 'function', 'ACCESS_DENIED');
  const caller = host.signal;
  check(!caller?.aborted, 'CANCELLED');
  const controller = new AbortController();
  const { signal } = controller;
  const cancel = () => controller.abort(new AnalysisError('CANCELLED'));
  const timeout = () => controller.abort(new AnalysisError('TIMEOUT'));
  const remaining = () => plan.budget.timeout_ms - (performance.now() - start);
  const active = () => {
    if (remaining() <= 0) timeout();
    signal.throwIfAborted();
  };
  caller?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(timeout, Math.max(1, Math.ceil(remaining())));
  const stopped = new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  async function execute() {
    active();
    let grant;
    try {
      grant = await host.authorize(plan, signal, operation);
    } catch {
      active();
      throw new AnalysisError('ACCESS_DENIED');
    }
    active();
    const access = permit(plan, grant);
    const groups = new Map();
    for (let part = 0; part < access.partitions; part++) {
      active();
      const { sql, bindings } = queryRuns(plan, access, part);
      let raw;
      try {
        raw = await access.read(sql, bindings, signal);
      } catch (error) {
        active();
        if (error?.code === 'DEADLINE') throw new AnalysisError('TIMEOUT');
        if (error?.code === 'CANCELLED') throw new AnalysisError('CANCELLED');
        if (error?.code === 'BUSY') throw new AnalysisError('OWNER_BUSY');
        if (error?.code === 'CAPACITY') throw new AnalysisError('LIMIT_EXCEEDED');
        throw new AnalysisError('EXECUTION_FAILED');
      }
      active();
      accumulate(plan, raw, groups);
    }
    const rows = finalize(plan, groups, access.partitions);
    const warnings = [];
    const summary = operation === 'profile' ? profile(plan.group_by[0], rows, warnings) : null;
    const result = {
      query_id: randomUUID(), plan, schema: schema(plan), source: access.source,
      run_partitions: access.partitions,
      exact: true, cache: 'disabled', warnings, evidence: [], rows,
      ...(summary ? { profile: summary } : {}),
      elapsed_ms: performance.now() - start,
    };
    check(Buffer.byteLength(JSON.stringify(result)) <= access.maxBytes, 'LIMIT_EXCEEDED');
    active();
    return result;
  }
  try {
    return await Promise.race([execute(), stopped]);
  } finally {
    clearTimeout(timer);
    caller?.removeEventListener('abort', cancel);
  }
}

/** Analyze the authorized, immutable main.agent_runs snapshot for one request. */
export function analyzeRuns(request, host) {
  return executeRuns(request, host, 'analyze');
}

/** Profile one permitted dimension on exactly the same eligible run population. */
export function profileRuns(request, host) {
  return executeRuns(request, host, 'profile');
}
