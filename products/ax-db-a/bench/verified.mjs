// Licensed under the Apache License, Version 2.0.

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { AnalysisError, createAnalyticsRuntime, registerDataset, startAnalysis } from '../index.mjs';
import { withLocalRead } from '../src/local.mjs';
import { createMcpSession } from '../src/mcp.mjs';
import { modelDigest } from '../src/runtime.mjs';
import { isEntry } from './entry.mjs';
import { definition, policy } from './verified-fixtures.mjs';
import { expectedMethod, gradeSession, salesFixture } from './verified-grader.mjs';
import { gradeAnswer, projectAnswer } from './verified-answer.mjs';

const require = createRequire(import.meta.url);
const command = 'node bench/verified.mjs';
const protocolVersion = '2025-11-25';
const pollMs = 5;
const completionPercent = 90;
const runtimeOptions = { max_concurrent: 1, max_queued: 16 };
const terminal = new Set(['completed', 'partial', 'failed', 'cancelled']);
const safeCode = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : 'EXECUTION_FAILED';

async function withFixture(api, sql, run) {
  const directory = await mkdtemp(join(tmpdir(), 'akidb-a-verified-'));
  try {
    const path = join(await realpath(directory), 'holdout.duckdb');
    const database = await api.DuckDBInstance.create(path, { threads: '1', enable_external_access: 'false' });
    try {
      const connection = await database.connect();
      try { (await connection.run(sql)).closeSync(); }
      finally { connection.closeSync(); }
    } finally {
      database.closeSync();
    }
    return await withLocalRead({ api }, path, run);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function runSdk(goal, effective, read) {
  const { dataset, allow_ratio_contributions, snapshot } = effective;
  const runtime = createAnalyticsRuntime(runtimeOptions);
  const reuse = { principal_id: 'local-operator', policy_version: '1', source_version: '1', data_revision: snapshot.id };
  const host = runtime.host({ allow_ratio_contributions, authorize: () => ({ ...effective, read, reuse }) });
  const start = performance.now();
  try {
    let session;
    try { session = await (await startAnalysis(dataset, goal, host)).result; }
    catch (error) { session = { status: 'rejected', error: safeCode(error?.code) }; }
    return { session, elapsed_ms: performance.now() - start };
  } finally {
    await runtime.close();
  }
}

function normalizedMcpError(code, goal, effective) {
  // MCP conceals both unknown and unauthorized names. The oracle can establish
  // that a name is registered and excluded without changing the real response.
  const dimensions = [...(goal.allowed_dimensions ?? []), ...(goal.time_dimension ? [goal.time_dimension] : [])];
  if (code === 'UNKNOWN_DIMENSION' && dimensions.some(name =>
    Object.hasOwn(definition.dimensions, name) && !effective.dimensions.includes(name))) return 'ACCESS_DENIED';
  return code;
}

async function runMcp(goal, effective, read, version) {
  const server = createMcpSession({ policy: effective, read, version });
  let nextId = 1;
  let start = performance.now();
  const request = (method, params) => server.handle({ jsonrpc: '2.0', id: nextId++, method, params });
  async function call(name, args) {
    const reply = (await request('tools/call', { name, arguments: args }))?.result;
    if (!reply?.structuredContent || typeof reply.isError !== 'boolean') throw new AnalysisError('MCP_PROTOCOL');
    return reply;
  }
  const finish = (session, wire_error = session.error) => ({ session, wire_error, elapsed_ms: performance.now() - start });
  try {
    const initialized = await request('initialize', { protocolVersion, capabilities: {},
      clientInfo: { name: 'akidb-a-verified', version: '1' } });
    await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const tools = (await request('tools/list', {}))?.result?.tools;
    if (initialized?.result?.protocolVersion !== protocolVersion || !Array.isArray(tools) ||
      !['start_analysis', 'get_analysis_result'].every(name => tools.some(tool => tool.name === name))) {
      throw new AnalysisError('MCP_PROTOCOL');
    }

    start = performance.now();
    const begun = await call('start_analysis', goal);
    if (begun.isError) {
      const code = safeCode(begun.structuredContent.error);
      return finish({ status: 'rejected', error: normalizedMcpError(code, goal, effective) }, code);
    }
    const { session_id } = begun.structuredContent;
    if (typeof session_id !== 'string') throw new AnalysisError('MCP_PROTOCOL');
    const deadline = start + effective.budget.timeout_ms + 2000;
    do {
      const reply = await call('get_analysis_result', { session_id });
      const record = reply.structuredContent;
      if (reply.isError) return finish({ status: 'transport_error', error: safeCode(record.error) });
      if (terminal.has(record.status)) return finish(record);
      await sleep(pollMs);
    } while (performance.now() < deadline);
    return finish({ status: 'transport_error', error: 'MCP_POLL_TIMEOUT' });
  } catch (error) {
    return finish({ status: 'transport_error', error: safeCode(error?.code) });
  } finally {
    await server.close();
  }
}

function numerical(result, method) {
  const { series, quality } = result ?? {};
  const count = input => Array.isArray(input) ? input.length : 0;
  return {
    claims: count(result?.claims), remainders: count(result?.remainders),
    quality_windows: Number(Boolean(quality?.baseline)) + Number(Boolean(quality?.assessment)),
    quality_dimensions: count(quality?.dimensions), series_summaries: Number(Boolean(series)),
    series_methods: Number(Boolean(method && isDeepStrictEqual(series?.method, method))), anomalies: count(series?.anomalies),
    changes: count(series?.changes), trends: Number(Boolean(series?.trend)),
  };
}

async function runTrial(route, entry, model, read, version) {
  const effective = { ...policy, ...entry.grant, dataset: model, allow_ratio_contributions: entry.allow_ratio_contributions };
  let reads = 0;
  let pending;
  function measured(...args) {
    reads++;
    pending = read(...args);
    return pending;
  }
  const { session, elapsed_ms, wire_error = session.error } = await route(entry.goal, effective, measured, version);
  await pending?.catch(() => {});
  const { expected } = entry;
  const serialized = JSON.parse(JSON.stringify(session));
  const grade = gradeSession(entry, serialized);
  const answer = gradeAnswer(entry, projectAnswer(serialized));
  if (grade.correct && !answer.correct) throw new Error('B4 business answer diverged from the common contract: ' + answer.reason);
  const method = expected.series && expectedMethod(expected.series, entry.goal);
  const target = method ? { ...expected, series: { ...expected.series, method } } : expected;
  return {
    entry, id: entry.id, cohort: entry.cohort, goal: entry.goal.goal, stratum: entry.stratum, elapsed_ms,
    expected: { status: expected.status, outcome: expected.outcome ?? null, error: expected.error ?? null },
    observed: { status: session.status, outcome: session.result?.outcome ?? null, error: session.error ?? null,
      wire_error: wire_error ?? null },
    grade, answer, reads, expected_reads: expected.queries,
    numerical: { expected: numerical(target, method), published: numerical(session.result, method) },
    expected_query_evidence: expected.outcome ? expected.queries : 0,
  };
}

const ratio = (numerator, denominator) => denominator ? numerator / denominator : null;
const sum = (rows, property) => rows.reduce((total, row) => total + row[property], 0);
const grouped = (rows, field, summarize) => Object.fromEntries(
  [...Map.groupBy(rows, row => row[field])].map(([key, items]) => [key, summarize(items)]),
);

function latency(trials) {
  const times = trials.map(trial => trial.elapsed_ms).toSorted((a, b) => a - b);
  const at = percentile => times[Math.ceil(percentile * times.length) - 1] ?? null;
  return { samples: times.length, p50_ms: at(0.50), p95_ms: at(0.95), p99_ms: at(0.99) };
}

export function detection(trials) {
  const rows = trials.map(trial => trial.grade.detection).filter(Boolean);
  const tp = sum(rows, 'tp'), fp = sum(rows, 'fp'), fn = sum(rows, 'fn'), tn = sum(rows, 'tn');
  const outside = rows.reduce((total, row) => total + (row.out_of_scope ?? 0), 0);
  return { tasks: rows.length, tp, fp, fn, tn, eligible: tp + fp + fn + tn, positives: tp + fn, negatives: tn + fp,
    ...(outside && { out_of_scope: outside }), predicted_positives: tp + fp + outside,
    precision: ratio(tp, tp + fp + outside), recall: ratio(tp, tp + fn), fpr: ratio(fp, fp + tn) };
}

function gate(observed, threshold) {
  return { observed, threshold, met: observed !== null && observed >= threshold };
}

// A correct partial answer cannot count as a verified completion. Bound
// the score using only the frozen labels, independently of observed runs.
export function completionLimit(entries) {
  let answerable = 0, maximum_verified = 0;
  for (const { cohort, expected } of entries) {
    if (cohort !== 'answerable') continue;
    answerable++;
    if (expected.status === 'completed' && expected.outcome === 'verified') maximum_verified++;
  }
  const minimum_verified = Math.ceil(answerable * completionPercent / 100);
  return { answerable, threshold: completionPercent / 100, minimum_verified, maximum_verified,
    maximum_rate: ratio(maximum_verified, answerable), attainable: answerable > 0 && maximum_verified >= minimum_verified };
}

function summarize(trials, cases) {
  if (trials.length !== cases.length || trials.some((trial, i) =>
    trial.entry !== cases[i] || trial.id !== cases[i].id || trial.cohort !== cases[i].cohort || trial.stratum !== cases[i].stratum ||
    trial.goal !== cases[i].goal.goal)) {
    throw new Error('A route omitted or substituted a frozen task');
  }
  const correct = trials.filter(trial => trial.grade.correct);
  const cohorts = grouped(trials, 'cohort', items => {
    const passed = items.filter(trial => trial.grade.correct).length;
    const partial = items.filter(trial => trial.observed.status === 'partial').length;
    return { tasks: items.length, correct: passed, incorrect: items.length - passed, partial, accuracy: ratio(passed, items.length) };
  });
  const verified = correct.filter(trial => trial.cohort === 'answerable' &&
    trial.observed.status === 'completed' && trial.observed.outcome === 'verified');
  const answerableCompletion = {
    tasks: cohorts.answerable.tasks, verified: verified.length,
    rate: ratio(verified.length, cohorts.answerable.tasks),
    incomplete: trials.filter(trial => trial.cohort === 'answerable' && !verified.includes(trial))
      .map(trial => trial.id),
  };
  const observed = trials.map(trial => trial.observed);
  const counts = field => grouped(observed.filter(row => row[field] != null), field, items => items.length);
  const physical = { expected: sum(trials, 'expected_reads'), observed: sum(trials, 'reads'),
    mismatches: trials.filter(trial => trial.reads !== trial.expected_reads).length };
  const query = { expected: sum(trials, 'expected_query_evidence'),
    published: sum(trials.map(trial => trial.grade.evidence), 'published'),
    verified: sum(correct.map(trial => trial.grade.evidence), 'verified') };
  const kinds = Object.keys(numerical());
  const complete = trials.filter(({ grade, numerical, expected_query_evidence }) =>
    grade.correct && grade.evidence.published === expected_query_evidence &&
    grade.evidence.verified === expected_query_evidence &&
    kinds.every(key => numerical.expected[key] === numerical.published[key]));
  const numericalTotal = (items, side, kind) => sum(items.map(trial => trial.numerical[side]), kind);
  const by_kind = Object.fromEntries(kinds.map(kind => [kind, { expected: numericalTotal(trials, 'expected', kind),
    published: numericalTotal(trials, 'published', kind), verified: numericalTotal(correct, 'published', kind) }]));
  const numericalEvidence = { ...Object.fromEntries(['expected', 'published', 'verified'].map(key =>
    [key, sum(Object.values(by_kind), key)])), by_kind };
  const seriesTrials = trials.filter(trial => trial.grade.detection);
  const detectionOverall = detection(seriesTrials);
  const detectionByStratum = grouped(seriesTrials, 'stratum', detection);
  const verifyEvidence = ({ expected, published, verified }) => gate(expected > 0 && expected === published
    ? ratio(verified, published) : null, 1);
  const caseSummary = trial => ({ id: trial.id, cohort: trial.cohort, stratum: trial.stratum,
    expected: trial.expected, observed: trial.observed });
  return {
    tasks: trials.length, correct: correct.length, incorrect: trials.length - correct.length, cohorts,
    business_answer_errors: trials.filter(trial => !trial.answer.correct).map(trial => trial.id),
    answerable_completion: answerableCompletion,
    status_counts: counts('status'), outcome_counts: counts('outcome'), error_counts: counts('error'),
    wire_error_counts: counts('wire_error'),
    normalized_errors: observed.filter(row => row.error && row.wire_error !== row.error).length,
    evidence: { query, numerical: numericalEvidence },
    operator_reads: { ...physical, by_scenario: grouped(trials, 'goal', items => ({
      expected: sum(items, 'expected_reads'), observed: sum(items, 'reads'),
    })) },
    wall_clock: { overall: latency(trials), by_scenario: grouped(trials, 'goal', latency),
      by_stratum: grouped(trials, 'stratum', latency),
      samples: trials.map(({ id, elapsed_ms, reads }) => ({ id, elapsed_ms, reads })) },
    detection: { overall: detectionOverall, by_stratum: detectionByStratum },
    error_cases: trials.filter(trial => trial.observed.error).map(caseSummary),
    failure_cases: trials.filter(trial => !trial.grade.correct || trial.reads !== trial.expected_reads).map(trial => ({
      ...caseSummary(trial), reason: trial.grade.reason ?? 'OWNER_READS',
      operator_reads: { expected: trial.expected_reads, observed: trial.reads },
    })),
    measured_gates: {
      deterministic_correctness: gate(ratio(correct.length, trials.length), 1),
      answerable_population: gate(cohorts.answerable.tasks, 100),
      answerable_accuracy: gate(cohorts.answerable.accuracy, 0.90),
      answerable_completion: gate(answerableCompletion.rate, completionPercent / 100),
      negative_accuracy: gate(cohorts.negative.accuracy, 0.95),
      detection_precision: gate(detectionOverall.precision, 0.85),
      detection_recall: gate(detectionOverall.recall, 0.80),
      strata_with_positives: Object.fromEntries(Object.entries(detectionByStratum).filter(([, counts]) => counts.positives)
        .map(([stratum, counts]) => [stratum, { precision: gate(counts.precision, 0.85), recall: gate(counts.recall, 0.80) }])),
      query_evidence: verifyEvidence(query), numerical_evidence: verifyEvidence(numericalEvidence),
      complete_task_evidence: gate(ratio(complete.length, trials.length), 1),
      matched_operator_reads: gate(ratio(trials.length - physical.mismatches, trials.length), 1),
    },
  };
}

function deterministicGatesMet({ strata_with_positives, answerable_completion, ...gates }) {
  return Object.values(gates).every(item => item.met) &&
    Object.values(strata_with_positives).every(item => item.precision.met && item.recall.met);
}

// Both local benchmarks grade trusted, separately pinned sales fixtures.
export async function measureSalesCases({ tasks, sql, command, summarize }) {
  const { version } = require('../package.json');
  const api = require('@duckdb/node-api');
  const model = registerDataset(definition);
  const start = performance.now();
  const started_at = new Date().toISOString();
  const trials = { sdk: [], mcp: [] };
  let setup_ms;
  await withFixture(api, sql, async read => {
    setup_ms = performance.now() - start;
    for (const [index, entry] of tasks.entries()) {
      const routes = index % 2 ? ['mcp', 'sdk'] : ['sdk', 'mcp'];
      for (const route of routes) trials[route].push(await runTrial(route === 'sdk' ? runSdk : runMcp, entry, model, read, version));
    }
  });
  const routes = { sdk: summarize(trials.sdk, tasks), mcp: summarize(trials.mcp, tasks) };
  return {
    routes,
    model: { dataset: model.dataset, version: model.version, sha256: modelDigest(model), llm: null },
    run: { command, started_at, setup_ms, elapsed_ms: performance.now() - start, concurrency: 1,
      repetitions_per_task_per_route: 1, alternating_route_order: true, owner: 'one shared local read-only DuckDB connection',
      result_cache: 'disabled', external_traffic: false, runtime: { ...runtimeOptions }, mcp_protocol: protocolVersion,
      mcp_poll_ms: pollMs, node: process.version, duckdb: api.version(), akidb_a: version,
      duckdb_node_api: require('@duckdb/node-api/package.json').version,
      environment: { platform: process.platform, architecture: process.arch, available_parallelism: availableParallelism() },
    },
  };
}

export const runVerifiedReport = () => measureFixture(salesFixture());
export const runPreviewReport = () => measureFixture(salesFixture(true));

async function measureFixture({ preview, identity, cases, seed, seedSql }) {
  const completion_limit = completionLimit(cases);
  if (preview && !completion_limit.attainable) {
    throw new Error('UNATTAINABLE_PREVIEW');
  }
  const { model, run, routes } = await measureSalesCases({
    tasks: cases, sql: seedSql, command: preview ? command + ' --preview' : command, summarize,
  });
  return {
    format: 'akidb-a-verified-report-v1', group: 'B4', mode: 'deterministic',
    fixture: { ...identity, seed, tasks: cases.length },
    completion_limit,
    model, run,
    measurement: {
      wall_clock: 'Monotonic milliseconds from workflow start to terminal response. MCP includes polling and tool calls. Initialization, fixture creation and grading are excluded. Percentiles use nearest rank.',
      operator_reads: 'Actual owner read invocations, including calls made by expected failed tasks.',
      completion: 'Only correctly graded, completed and verified answers count toward full completion. Expected partial results count toward grading accuracy alone.',
      evidence: 'The independent grader checks the JSON answers, scoped evidence, graph edges and plan and result digests. Raw source bytes remain outside this check.',
      denial_mapping: 'MCP UNKNOWN_DIMENSION is graded as ACCESS_DENIED only for a registered dimension absent from the case policy. The wire code is retained in counts.',
      detection: 'Point presence on frozen sales assessment dates. Undefined precision, recall and FPR are null. Run the separate noisy meter controls before interpreting the sales gates.',
    },
    routes,
    baselines: { B2: { status: 'unavailable', reason: 'NO_MATCHED_LLM_RUN' },
      B3: { status: 'unavailable', reason: 'NO_MATCHED_RC_WORKFLOW_RUN' } },
    comparison_gates: { accuracy_improvement: 'unavailable', evidence_improvement: 'unavailable',
      query_reduction_vs_B3: 'unavailable', latency_comparison: 'unavailable' },
    deterministic_gates_met: Object.values(routes).every(route => deterministicGatesMet(route.measured_gates)),
    measured_gates_met: Object.values(routes).every(route => deterministicGatesMet(route.measured_gates) &&
      route.measured_gates.answerable_completion.met),
  };
}

if (isEntry(import.meta)) {
  const args = process.argv.slice(2);
  const preview = args[0] === '--preview';
  if (preview) args.shift();
  const strict = args.length === 1 && args[0] === '--require-completion';
  const checkOnly = args.length === 1 && args[0] === '--check-completion-limit';
  const usage = `Usage: ${command} [--preview] [--require-completion | --check-completion-limit]`;
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log(`${usage}\n\nRun the frozen local B4 evaluation over SDK and MCP. Add --require-completion to enforce the full completion goal.
Use --preview for the independently frozen M2 tasks. This always enforces completion.
Use --check-completion-limit to check feasibility without running either route.`);
  } else if (args.length && !strict && !checkOnly) {
    console.error(usage);
    process.exitCode = 1;
  } else {
    try {
      if (checkOnly) {
        const { cases, identity } = salesFixture(preview);
        const completion_limit = completionLimit(cases);
        console.log(JSON.stringify({ fixture_sha256: identity.sha256, completion_limit }, null, 2));
        if (!completion_limit.attainable) process.exitCode = 1;
      } else {
        const report = await (preview ? runPreviewReport() : runVerifiedReport());
        console.log(JSON.stringify(report, null, 2));
        if (!report.deterministic_gates_met || ((strict || preview) && !report.measured_gates_met)) process.exitCode = 1;
      }
    } catch {
      console.error('The local B4 evaluation could not complete.');
      process.exitCode = 1;
    }
  }
}
