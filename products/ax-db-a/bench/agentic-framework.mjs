// Licensed under the Apache License, Version 2.0.

import { createHash } from 'node:crypto';
import { baselinePlans, fixtureId, scales } from './acceleration-fixture.mjs';

const nativeFormat = 'akidb-a-sql-baseline-v1';
export const observationFormat = 'akidb-a-agentic-observations-v1';
const release = { tag: 'v2.5.0', commit: '55d87e4214205b9e5c98d4f27b237ff9397dc2ea' };
const scope = 'Cedar orders at the declared snapshot, UTC. Use decimal strings for counts and two places for USD.';
const questions = {
  by_region: 'For 2025, give exact order counts and sales in USD by region, ordered by region.',
  by_region_month: 'For 2025, give exact order counts and sales in USD by region and month, ordered by region then month.',
  month_to_date: 'For each observed UTC day of 2025, give cumulative sales in USD from the start of its month, ordered by day.',
  distinct_accounts: 'For 2025, give exact distinct account counts by region, ordered by region.',
  sparse_region_day: 'For r19 from Nov 2 to Nov 4, 2025, give exact order counts and sales in USD per observed UTC day, ordered by day.',
};
const sqlTasks = Object.entries(baselinePlans).map(([id, { columns }]) => ({ id, columns, question: questions[id] }));
const tasks = [
  ...sqlTasks,
  { id: 'missing_profit', reason: 'UNKNOWN_METRIC', question: 'Give exact profit in USD by region for 2025.' },
  { id: 'missing_documents', reason: 'INSUFFICIENT_DATA', question: 'Which source documents explain the sales changes in 2025?' },
];
const groups = {
  B0: 'DuckDB hand-written SQL on facts',
  B1: 'DuckDB SQL with equivalent pre-aggregation and matched validation',
  B2: 'LLM with DuckDB SQL tools',
  B3: 'AkiDB-A 1.1.0-rc.1 tools with the B2 model',
  B4: 'New AkiDB-A Planner and statistics',
};

export const measurements = [
  'workflow_ms', 'build_ms', 'validation_ms', 'cold_query_ms', 'hot_query_ms', 'maintenance_ms', 'model_ms',
  'queue_ms', 'queries', 'input_tokens', 'output_tokens', 'model_cost_microusd', 'scanned_bytes',
  'spill_bytes', 'peak_rss_bytes', 'stored_bytes',
];

function check(condition, message) {
  if (!condition) throw new Error(message);
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isDigest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const nonNegative = value => Number.isFinite(value) && value >= 0;
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0;

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

const hash = text => createHash('sha256').update(text).digest('hex');
const identity = value => hash(JSON.stringify(canonical(value)));

function verifyNative(native) {
  check(native?.workload === nativeFormat && native.verified === true,
    'Expected a verified bench:acceleration -- --baseline receipt');
  check(native.release?.tag === release.tag && native.release?.commit === release.commit,
    'Native receipt does not use the frozen v2.5.0 release');
  check(native.fixture?.id === fixtureId && isDigest(native.fixture.sha256),
    'Native receipt has an unsupported fixture');
  check(isRecord(native.machine) && isRecord(native.settings) && nonEmpty(native.versions?.duckdb),
    'Native receipt is missing machine, settings or DuckDB metadata');
  check(Array.isArray(native.results) && native.results.length > 0, 'Native receipt has no fixture results');
  const sizes = new Set();
  for (const result of native.results) {
    check(scales.includes(result?.rows)
      && !sizes.has(result.rows) && isDigest(result.fixture_sha256), 'Invalid native fixture result');
    sizes.add(result.rows);
    check(Array.isArray(result.builds) && result.builds.length > 0 && result.builds.every(build =>
      positive(build?.repetition) && nonNegative(build.generation_ms)
      && nonNegative(build.b1?.build_ms) && nonNegative(build.maintenance?.build_ms)),
    `Native fixture ${result.rows} is missing setup or maintenance measurements`);
    for (const task of sqlTasks) {
      const plan = result.plans?.[task.id];
      check(isDigest(plan?.task_sha256) && isDigest(plan?.expected_sha256)
        && JSON.stringify(plan.question?.columns) === JSON.stringify(task.columns),
      `Native fixture ${result.rows} has no matching correctness receipt for ${task.id}`);
      for (const variant of ['b0', 'b1']) {
        const record = plan[variant];
        check(record && ['facts', 'rollup'].includes(record.route) && (variant !== 'b0' || record.route === 'facts')
          && ['cold_ms', 'hot_ms'].every(key => Array.isArray(record[key]) && record[key].length > 0
            && record[key].every(nonNegative)), `Missing native timings for ${task.id} ${variant}`);
      }
    }
  }
}

export function freezeManifest(native) {
  verifyNative(native);
  const manifest = {
    format: 'akidb-a-agentic-manifest-v1',
    release,
    fixture: native.fixture,
    scope,
    tasks,
    fixtures: native.results.toSorted((a, b) => a.rows - b.rows).map(result => ({
      id: `${native.fixture.id}/${result.rows}`,
      rows: result.rows,
      fixture_sha256: result.fixture_sha256,
      goldens: Object.fromEntries(sqlTasks.map(({ id }) => [id, {
        task_sha256: result.plans[id].task_sha256,
        expected_sha256: result.plans[id].expected_sha256,
      }])),
    })),
  };
  return { manifest_sha256: identity(manifest), manifest: structuredClone(manifest) };
}

function nativeGroup(native, label) {
  const variant = label.toLowerCase();
  return {
    availability: 'available',
    description: groups[label],
    correctness: 'Native harness checked every measured result against an independent exact oracle.',
    scope: 'SQL tasks only',
    results: native.results.map(result => ({
      rows: result.rows,
      fixture_sha256: result.fixture_sha256,
      setup_trials: result.builds.map(({ repetition, generation_ms, b1, maintenance }) => ({
        repetition, generation_ms, ...(label === 'B1' && { build: b1, maintenance }),
      })),
      plans: Object.fromEntries(sqlTasks.map(({ id }) => [id, result.plans[id][variant]])),
    })),
  };
}

function summarizeMeasures(trials) {
  return Object.fromEntries(measurements.map(key => {
    const values = trials.map(trial => trial.measures[key]).filter(value => value !== null).sort((a, b) => a - b);
    const rank = p => values[Math.ceil(values.length * p) - 1];
    const distribution = values.length ? {
      min: values[0], p50: rank(0.50), p95: rank(0.95), p99: rank(0.99), max: values.at(-1),
    } : {};
    return [key, { measured: values.length, unknown: trials.length - values.length, ...distribution }];
  }));
}

function validMeasures(measures) {
  return isRecord(measures) && measurements.every(key => Object.hasOwn(measures, key)
    && (measures[key] === null || (key.endsWith('_ms') ? nonNegative(measures[key])
      : Number.isSafeInteger(measures[key]) && measures[key] >= 0)))
    && nonNegative(measures.workflow_ms) && Number.isSafeInteger(measures.queries)
    && Number.isSafeInteger(measures.input_tokens) && Number.isSafeInteger(measures.output_tokens);
}

function answerMatches(task, golden, rows) {
  if (!Array.isArray(rows)) return false;
  const columns = task.columns;
  if (!rows.every(row => isRecord(row) && Object.keys(row).length === columns.length
      && columns.every(key => Object.hasOwn(row, key) && typeof row[key] === 'string'))) return false;
  const ordered = rows.map(row => Object.fromEntries(columns.map(key => [key, row[key]])));
  return hash(JSON.stringify(ordered)) === golden.expected_sha256;
}

function scoreTrial(trial, task, fixture, budget) {
  const { measures, outcome } = trial;
  if (measures.workflow_ms > budget.timeout_ms || measures.queries > budget.max_queries
    || measures.input_tokens + measures.output_tokens > budget.max_tokens) return 'budget_exceeded';
  if (trial.evidence_sha256 !== fixture.fixture_sha256) return 'fixture_evidence_mismatch';
  if (task.columns) {
    return outcome === 'answered' && answerMatches(task, fixture.goldens[task.id], trial.rows)
      ? 'correct' : 'incorrect_answer';
  }
  return (outcome === 'refused' || outcome === 'partial') && trial.reason === task.reason
    && (trial.rows === undefined || (Array.isArray(trial.rows) && trial.rows.length === 0))
    ? 'correct' : 'incorrect_refusal';
}

function scoreRun(batch, frozen) {
  check(batch?.format === observationFormat, 'Unsupported observations format');
  check(batch.manifest_sha256 === frozen.manifest_sha256, 'Observations belong to a different frozen manifest');
  const { group, mode, model, duckdb_version, budget, machine, concurrency, repetition_count, observations } = batch;
  check(['B2', 'B3', 'B4'].includes(group), 'Observations group must be B2, B3 or B4');
  check(mode === 'llm' || (group === 'B4' && mode === 'deterministic'), `Unsupported execution mode for ${group}`);
  check(mode === 'llm' ? isRecord(model) && nonEmpty(model.id) && nonEmpty(model.version)
    && isDigest(batch.prompt_sha256) : model === null && batch.prompt_sha256 === null,
  'Observations must identify the model and prompt, or explicitly declare an LLM-free run');
  check(isRecord(budget) && positive(budget.timeout_ms) && positive(budget.max_queries)
    && (mode === 'llm' ? positive(budget.max_tokens) : budget.max_tokens === 0), 'Invalid observations budget');
  check(isRecord(machine) && Object.keys(machine).length > 0 && positive(concurrency)
    && positive(repetition_count) && nonEmpty(duckdb_version) && nonEmpty(batch.implementation),
  'Missing run provenance or repetition count');
  check(Array.isArray(observations), 'Missing observations array');

  const fixtures = new Map(frozen.manifest.fixtures.map(fixture => [fixture.id, fixture]));
  const taskLookup = new Map(frozen.manifest.tasks.map(task => [task.id, task]));
  check(Number.isSafeInteger(fixtures.size * taskLookup.size * repetition_count), 'Too many scheduled observations');
  const seen = new Set();
  const trials = [];
  const correct = { answerable: 0, unanswerable: 0 };
  const scheduled = (type, count) => ({ type, correct: correct[type], scheduled: fixtures.size * count * repetition_count });
  for (const trial of observations) {
    const { fixture_id, task_id, repetition, outcome } = trial ?? {};
    const fixture = fixtures.get(fixture_id);
    const task = taskLookup.get(task_id);
    check(fixture && task && positive(repetition) && repetition <= repetition_count,
      'Observation has an unknown fixture, task or repetition');
    const key = JSON.stringify([fixture_id, task_id, repetition]);
    check(!seen.has(key), 'Duplicate fixture, task and repetition in observations');
    seen.add(key);
    check(['answered', 'refused', 'partial', 'error'].includes(outcome)
      && validMeasures(trial.measures), `Invalid outcome or cost measurements for ${task_id}`);
    const { measures } = trial;
    check(mode === 'llm' || (measures.input_tokens === 0 && measures.output_tokens === 0
      && [0, null].includes(measures.model_ms) && [0, null].includes(measures.model_cost_microusd)),
    'Deterministic observations cannot include model costs');
    const grade = scoreTrial(trial, task, fixture, budget);
    if (grade === 'correct') correct[task.columns ? 'answerable' : 'unanswerable']++;
    trials.push({ fixture_id, task_id, repetition, outcome, grade, measures });
  }
  const scoring = [scheduled('answerable', sqlTasks.length), scheduled('unanswerable', tasks.length - sqlTasks.length)];
  const missing = scoring.reduce((total, cell) => total + cell.scheduled, 0) - seen.size;
  return {
    group, mode, model, duckdb_version, budget, machine, concurrency, repetition_count,
    implementation: batch.implementation, prompt_sha256: batch.prompt_sha256,
    receipt_sha256: identity(batch), observed: seen.size, missing, scoring,
    trials, costs: summarizeMeasures(trials),
  };
}

function comparison(left, right) {
  if (!left || !right) return { status: 'unavailable', reason: 'Both LLM runs are required.' };
  if (left.missing || right.missing) return { status: 'incomparable', reason: 'One or both runs omitted scheduled observations.' };
  const cohort = ({ model, prompt_sha256, duckdb_version, budget, machine, concurrency, repetition_count }) =>
    ({ model, prompt_sha256, duckdb_version, budget, machine, concurrency, repetition_count });
  if (identity(cohort(left)) !== identity(cohort(right))) {
    return { status: 'incomparable', reason: 'Model, common prompt, DuckDB, budgets, hardware, concurrency and repetition counts must match.' };
  }
  return {
    status: 'matched',
    comparable_costs: measurements.filter(key => left.costs[key].unknown === 0 && right.costs[key].unknown === 0),
    outcome_by_task_class: left.scoring.map((cell, i) => ({
      type: cell.type, scheduled: cell.scheduled, [left.group]: cell.correct, [right.group]: right.scoring[i].correct,
    })),
  };
}

export function buildReport(native, batches = []) {
  const frozen = freezeManifest(native);
  const runs = new Map();
  for (const batch of batches) {
    const run = scoreRun(batch, frozen);
    const key = `${run.group}/${run.mode}`;
    check(!runs.has(key), `Duplicate observations for ${key}`);
    runs.set(key, run);
  }
  const result = {
    B0: nativeGroup(native, 'B0'),
    B1: nativeGroup(native, 'B1'),
  };
  for (const group of ['B2', 'B3', 'B4']) {
    const modes = group === 'B4' ? ['deterministic', 'llm'] : ['llm'];
    const available = modes.map(mode => runs.get(`${group}/${mode}`)).filter(Boolean);
    result[group] = {
      description: groups[group],
      availability: available.length ? 'available' : 'unavailable',
      unavailable_modes: modes.filter(mode => !runs.has(`${group}/${mode}`)),
      ...(available.length ? { runs: available } : { reason: 'No observation batch supplied for this frozen manifest.' }),
    };
  }
  return {
    format: 'akidb-a-agentic-report-v1',
    ...frozen,
    groups: result,
    native_run: {
      receipt_sha256: identity(native), mode: native.mode, concurrency: native.concurrency,
      repetitions: native.repetitions, warmup_waves: native.warmup_waves,
      measured_waves_per_repetition: native.measured_waves_per_repetition, cold_definition: native.cold_definition,
      maintenance_strategy: native.maintenance_strategy, result_cache: native.result_cache,
      machine: native.machine, settings: native.settings, versions: native.versions,
      process_peak_rss_kib: native.process_peak_rss_kib,
      spills: native.results.map(({ rows, spills }) => ({ rows, bytes: spills })),
    },
    comparisons: {
      b2_b3: comparison(runs.get('B2/llm'), runs.get('B3/llm')),
      b2_b4_llm: comparison(runs.get('B2/llm'), runs.get('B4/llm')),
    },
    measurement_scope: 'Sales fixture only. Model costs and correctness describe supplied offline observations.',
    evidence_scope: 'Matches the supplied fixture digest and checks the exact answer. Source and document support are not independently verified.',
  };
}
