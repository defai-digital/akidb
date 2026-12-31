// Licensed under the Apache License, Version 2.0.

import { executePlan } from './execution.mjs';
import { agentRuns, check, fields, freeze, permit, profilePlan, validate } from './contract.mjs';
import { authorizeEvidence, resolveEvidence, validateEvidenceRequest } from './evidence.mjs';
import { queryRuns } from './run-query.mjs';
import { digest } from './runtime.mjs';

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

export function finalize(plan, groups, partitions) {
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

function combine(chart, access, evidence, max_gap_ms) {
  const { query_id, elapsed_ms, cache, ...stable } = chart;
  const scope = {
    version: 1, join_key: 'run_id', cardinality: 'one_to_many', common_cutoff: false,
    fact_snapshot_id: chart.source.snapshot_id, cutoff_revision: chart.source.cutoff_revision, max_gap_ms,
  };
  const query_fingerprint = digest([scope, access.workspace, chart.plan, chart.source, chart.run_partitions,
    evidence.observations, evidence.references]);
  const result_fingerprint = digest([query_fingerprint, stable, evidence]);
  return freeze({ chart, evidence, manifest: { ...scope, query_fingerprint, result_fingerprint } });
}

async function executeRuns(request, host, operation, links) {
  const start = performance.now();
  const plan = operation === 'profile' ? profilePlan(request) : validate(request);
  const ids = links && [...new Set(links.request.references.map(item => item.run_id))];
  let evidence;
  return executePlan({
    start, plan, host, operation, catalog: agentRuns, authorize: permit,
    // No result reuse across independent authorities. Keep runtime admission,
    // one deadline and the host byte budget over the combined response.
    reuse: !links,
    assemble: links && ((chart, access) => combine(chart, access, evidence, links.max_gap_ms)),
    async compute(access, read, signal, stopped) {
      const documents = links && await Promise.race([
        authorizeEvidence(links.request, links.authorize, signal, access, links.max_gap_ms), stopped,
      ]);
      const groups = new Map();
      let matched = 0n;
      for (let part = 0; part < access.partitions; part++) {
        const raw = await read(queryRuns(plan, access, part, ids));
        accumulate(plan, raw, groups);
        if (links) {
          const inPartition = count(raw[0].cited_runs);
          check(raw.every(row => row.cited_runs === inPartition), 'INVALID_RESULT');
          matched += inPartition;
          check(matched <= BigInt(ids.length), 'INVALID_RESULT');
        }
      }
      if (links) {
        // Hash partitions are disjoint by run_id. Each eligible run has a
        // single visible revision even when several citations reference it.
        check(matched === BigInt(ids.length), 'ACCESS_DENIED');
        evidence = await Promise.race([resolveEvidence(links.request, documents, signal), stopped]);
      }
      const rows = finalize(plan, groups, access.partitions);
      const warnings = [];
      const result = { schema: schema(plan), run_partitions: access.partitions, warnings, rows };
      if (operation === 'profile') result.profile = profile(plan.group_by[0], rows, warnings);
      return result;
    },
  });
}

/** Analyze the authorized, immutable main.agent_runs snapshot for one request. */
export function analyzeRuns(request, host) {
  return executeRuns(request, host, 'analyze');
}

/** Verify cited runs and document versions within the same bounded chart operation. */
export async function analyzeRunsWithEvidence(input, host) {
  fields(input, ['request', 'evidence']);
  // The chart budget bounds the combined call. A separate evidence deadline
  // would be ignored here, so reject it instead.
  check(!(input.evidence && Object.hasOwn(input.evidence, 'timeout_ms')));
  const request = validateEvidenceRequest(input.evidence);
  const max_gap_ms = host?.max_gap_ms;
  const authorize = host?.authorizeEvidence;
  check(typeof authorize === 'function' && Number.isSafeInteger(max_gap_ms) && max_gap_ms >= 0,
    'ACCESS_DENIED');
  return executeRuns(input.request, host, 'analyze', {
    request, max_gap_ms, authorize: authorize.bind(host),
  });
}

/** Profile one permitted dimension on exactly the same eligible run population. */
export function profileRuns(request, host) {
  return executeRuns(request, host, 'profile');
}
