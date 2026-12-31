// Licensed under the Apache License, Version 2.0.

// Preparation and scoring need only JSON. Only the explicit compare command
// loads the native runner, which always queries the local frozen sales data.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { isEntry } from './entry.mjs';
import { gradeAnswer } from './verified-answer.mjs';
import { definition } from './verified-fixtures.mjs';
import { salesFixture } from './verified-grader.mjs';

const release = '55d87e4214205b9e5c98d4f27b237ff9397dc2ea';
const groups = ['B2', 'B3'];
const fingerprints = ['prompt_sha256', 'hardware_sha256', 'runtime_sha256', 'b2_tools_sha256', 'b3_tools_sha256'];
const profileKeys = ['model', 'model_revision', ...fingerprints, 'max_tokens', 'timeout_ms', 'repetitions'];
const counts = ['queries', 'tool_calls', 'input_tokens', 'output_tokens', 'scanned_bytes'];
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;

function check(condition, code) {
  if (!condition) throw new Error(code);
}

function fields(record, names) {
  return record !== null && typeof record === 'object' && !Array.isArray(record) &&
    Object.keys(record).length === names.length && names.every(key => Object.hasOwn(record, key));
}

function build(profile, nonce, { cases, identity, preview }) {
  check(digest(nonce) && fields(profile, profileKeys) &&
    [profile.model, profile.model_revision].every(name => typeof name === 'string' && name.length <= 256 &&
      name.trim().length > 0 && name.trim() === name) &&
    !/^(latest|default|unknown|unversioned|auto)$/i.test(profile.model_revision) &&
    fingerprints.every(key => digest(profile[key])) &&
    positive(profile.max_tokens) && positive(profile.timeout_ms) &&
    positive(profile.repetitions) && profile.repetitions <= 10, 'INVALID_PROFILE');

  // Randomize the order and strip the descriptive case IDs, cohort, row
  // predicates, snapshot IDs and goldens. Only the operator can map a
  // token to the original access policy for that task.
  const binding = preview ? identity : identity.sha256;
  const entries = new Map(cases.map((entry, index) => [hash([nonce, binding, index]), entry])
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  const tasks = Array.from(entries, ([task_id, { goal }]) => ({
    task_id, goal, metric: definition.metrics[goal.metric], max_queries: goal.budget?.max_queries ?? 40,
  }));
  const { repetitions, timeout_ms, max_tokens } = profile;
  const body = { format: 'akidb-a-verified-challenge-v1', profile_sha256: hash(profileKeys.map(key => profile[key])),
    repetitions, timeout_ms, max_tokens, tasks };
  return { entries, challenge: { ...body, challenge_sha256: hash(body) } };
}

export function prepareHandoff(profile, { preview = false } = {}) {
  const fixture = salesFixture(preview);
  const nonce = randomBytes(32).toString('hex');
  const { challenge } = build(profile, nonce, fixture);
  return { challenge, operator: { profile: structuredClone(profile), nonce, challenge_sha256: challenge.challenge_sha256,
    ...(preview && { fixture: fixture.identity }) } };
}

export function recoverHandoff(operator) {
  const preview = Object.hasOwn(operator ?? {}, 'fixture');
  const names = ['profile', 'nonce', 'challenge_sha256'];
  if (preview) names.push('fixture');
  check(fields(operator, names), 'INVALID_OPERATOR');
  const fixture = salesFixture(preview);
  check(!preview || isDeepStrictEqual(operator.fixture, fixture.identity), 'FIXTURE_CHANGED');
  const result = build(operator.profile, operator.nonce, fixture);
  check(operator.challenge_sha256 === result.challenge.challenge_sha256, 'CHALLENGE_CHANGED');
  return { ...result, fixture };
}

function scoreGroup(operator, entries, batch) {
  const { profile } = operator;
  const observed = new Map();
  const latencies = [];
  const totals = Object.fromEntries(counts.map(key => [key, 0]));
  const reasons = {};
  let correct = 0, full = 0, negative = 0, over = 0;
  if (batch) {
    const b2 = batch.group === 'B2';
    check(fields(batch, ['format', 'group', 'challenge_sha256', 'profile', 'tools_sha256', 'implementation',
      'duckdb', 'node_api', 'observations']) && batch.format === 'akidb-a-verified-observations-v1' &&
      batch.challenge_sha256 === operator.challenge_sha256 && isDeepStrictEqual(batch.profile, profile) &&
      batch.tools_sha256 === (b2 ? profile.b2_tools_sha256 : profile.b3_tools_sha256) &&
      batch.implementation === (b2 ? 'bounded-duckdb-sql' : release) &&
      batch.duckdb === 'v2.0.0' && batch.node_api === '2.0.0-r.1' &&
      Array.isArray(batch.observations) && batch.observations.length <= entries.size * profile.repetitions,
    'MISMATCHED_CAPTURE');
    for (const observation of batch.observations) {
      check(fields(observation, ['task_id', 'repetition', 'trace_sha256', 'answer', 'measures']) &&
        digest(observation.trace_sha256), 'INVALID_OBSERVATION');
      const { task_id, repetition, answer, measures } = observation;
      const entry = entries.get(task_id);
      check(entry && positive(repetition) && repetition <= profile.repetitions, 'INVALID_SLOT');
      const slot = task_id + '/' + repetition;
      check(!observed.has(slot), 'INVALID_SLOT');
      check(fields(measures, [...counts, 'workflow_ms']) && Number.isFinite(measures.workflow_ms) &&
        measures.workflow_ms > 0 && counts.every(key => Number.isSafeInteger(measures[key]) && measures[key] >= 0),
      'INVALID_MEASURES');
      latencies.push(measures.workflow_ms);
      for (const key of counts) {
        totals[key] += measures[key];
        check(Number.isSafeInteger(totals[key]), 'MEASURE_OVERFLOW');
      }
      const exceeded = measures.queries > (entry.goal.budget?.max_queries ?? 40) ||
        measures.workflow_ms > profile.timeout_ms || measures.input_tokens + measures.output_tokens > profile.max_tokens;
      const grade = gradeAnswer(entry, answer);
      observed.set(slot, grade.correct);
      const reason = exceeded ? 'OVER_BUDGET' : grade.reason;
      if (reason) {
        reasons[reason] = (reasons[reason] ?? 0) + 1;
        if (exceeded) over++;
      } else {
        correct++;
        if (entry.cohort === 'negative') negative++;
        else if (answer.status === 'completed' && answer.outcome === 'verified') full++;
      }
    }
  }
  const expected = entries.size * profile.repetitions;
  const missing = expected - observed.size;
  const answerable = entries.values().filter(entry => entry.cohort === 'answerable').toArray().length * profile.repetitions;
  latencies.sort((a, b) => a - b);
  const percentile = quantile => latencies[Math.ceil(latencies.length * quantile) - 1] ?? null;
  return { observed, summary: {
    status: !batch ? 'unavailable' : missing ? 'incomplete' : 'complete', expected, received: observed.size, missing,
    business_correct: [...observed.values()].filter(Boolean).length, correct, full_answers: full,
    answerable, correct_negative: negative, negatives: expected - answerable,
    over_budget: over, failure_reasons: reasons, evidence_verified: false,
    measured: observed.size ? { ...totals, p50_ms: percentile(0.5), p95_ms: percentile(0.95),
      p99_ms: percentile(0.99) } : null,
  } };
}

function pair(left, right, first, second) {
  const a = first + '_only', b = second + '_only';
  const result = { [a]: 0, [b]: 0, both: 0, neither: 0 };
  for (const [slot, correct] of left) {
    check(right.has(slot), 'MISSING_PAIR');
    if (correct) result[right.get(slot) ? 'both' : a]++;
    else result[right.get(slot) ? b : 'neither']++;
  }
  return result;
}

function grade(operator, batches) {
  const { entries, fixture } = recoverHandoff(operator);
  check(Array.isArray(batches) && batches.length <= 2 && batches.every(batch => groups.includes(batch?.group)) &&
    new Set(batches.map(batch => batch.group)).size === batches.length, 'INVALID_GROUPS');
  const [b2, b3] = groups.map(group => scoreGroup(operator, entries, batches.find(batch => batch.group === group)));
  const paired = [b2, b3].every(group => group.summary.status === 'complete');
  const report = { format: 'akidb-a-verified-scores-v1', challenge_sha256: operator.challenge_sha256,
    fixture_sha256: fixture.identity.sha256, groups: { B2: b2.summary, B3: b3.summary }, paired,
    answer_pairs: paired ? pair(b2.observed, b3.observed, 'B2', 'B3') : null, comparison_to_B4: 'unavailable' };
  return { report, entries, fixture, b2, b3 };
}

export function scoreHandoff(operator, batches) {
  return grade(operator, batches).report;
}

// Compare business answers on identical tasks. Run B4 once per task and
// route. Never infer trace validity, a model cost or a speedup from a hash.
async function compare(operator, batches) {
  const { report, entries, fixture, b2, b3 } = grade(operator, batches);
  if (!report.paired) return report;
  const { runPreviewReport, runVerifiedReport } = await import('./verified.mjs');
  const local = await (fixture.preview ? runPreviewReport() : runVerifiedReport());
  check(isDeepStrictEqual(local.fixture, { ...fixture.identity, seed: fixture.seed, tasks: entries.size }), 'FIXTURE_CHANGED');
  check(local.run.duckdb === 'v2.0.0' && local.run.duckdb_node_api === '2.0.0-r.1', 'MISMATCHED_ENGINE');
  check(local.run.repetitions_per_task_per_route === 1 && fields(local.routes, ['sdk', 'mcp']), 'INVALID_B4_ROUTES');
  const ids = new Set(entries.values().map(entry => entry.id));
  const comparison = { scope: 'business_answers_only', b4_repetitions_per_route: 1,
    b4_completion_limit: local.completion_limit,
    b4_deterministic_gates_met: local.deterministic_gates_met, b4_measured_gates_met: local.measured_gates_met };
  for (const [name, route] of Object.entries(local.routes)) {
    check(route.tasks === entries.size && Array.isArray(route.business_answer_errors), 'INVALID_B4_COVERAGE');
    const failures = new Set(route.business_answer_errors);
    check(route.business_answer_errors.length === failures.size && failures.isSubsetOf(ids), 'INVALID_B4_COVERAGE');
    const outcomes = new Map();
    for (const [task_id, entry] of entries) {
      for (let i = 1; i <= operator.profile.repetitions; i++) outcomes.set(task_id + '/' + i, !failures.has(entry.id));
    }
    comparison[name] = { B2: pair(b2.observed, outcomes, 'B2', 'B4'), B3: pair(b3.observed, outcomes, 'B3', 'B4'),
      b4_answers_correct: route.tasks - failures.size, b4_verified_full_answers: route.answerable_completion.verified,
      b4_reads: route.operator_reads.observed };
  }
  report.comparison_to_B4 = comparison;
  return report;
}

function readJson(path) {
  const file = statSync(path);
  check(file.isFile() && file.size <= 16 * 1024 * 1024, 'INVALID_FILE');
  return JSON.parse(readFileSync(path, 'utf8'));
}

if (isEntry(import.meta)) {
  const [command, file, ...args] = process.argv.slice(2);
  try {
    if (command === 'prepare' && file) {
      const { positionals: [profile, output, ...extra], values } = parseArgs({ args: [file, ...args], allowPositionals: true,
        options: { preview: { type: 'boolean', default: false } } });
      check(profile && output && extra.length === 0, 'INVALID_ARGUMENTS');
      const handoff = prepareHandoff(readJson(profile), { preview: values.preview });
      mkdirSync(output, { mode: 0o700 });
      for (const [name, value] of Object.entries(handoff)) {
        writeFileSync(join(output, name + '.json'), JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
      }
      console.log(JSON.stringify({ challenge_sha256: handoff.challenge.challenge_sha256, tasks: handoff.challenge.tasks.length }));
    } else if (['score', 'compare'].includes(command) && file && args.length <= 2) {
      const evaluate = command === 'compare' ? compare : scoreHandoff;
      const report = await evaluate(readJson(file), args.map(readJson));
      console.log(JSON.stringify(report));
      if (!report.paired) process.exitCode = 1;
    } else {
      console.error('Usage: node bench/verified-handoff.mjs prepare [--preview] PROFILE NEW_DIRECTORY | score|compare OPERATOR [B2] [B3]');
      if (command !== '--help') process.exitCode = 2;
    }
  } catch {
    console.error('Invalid handoff, observations or output directory.');
    process.exitCode = 2;
  }
}
