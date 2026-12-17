// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { fixtureSha256 as coverageSha256, pairs } from '../bench/coverage-fixtures.mjs';
import { summarizeCoverage } from '../bench/verified-coverage.mjs';
import { cases, fixtureSha256, fixtureVersion, seed } from '../bench/verified-fixtures.mjs';
import { prepareHandoff, recoverHandoff } from '../bench/verified-handoff.mjs';
import { completionLimit } from '../bench/verified.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const command = promisify(execFile);
const frozenLimit = { answerable: 108, threshold: 0.90, minimum_verified: 98, maximum_verified: 93,
  maximum_rate: 93 / 108, attainable: false };

test('completion requires both the completed status and verified outcome on an answerable task', () => {
  const item = (status, outcome, cohort = 'answerable') => ({ cohort, expected: { status, outcome } });
  const negative = item('completed', 'verified', 'negative');
  assert.deepEqual(completionLimit([negative]), { answerable: 0, threshold: 0.90, minimum_verified: 0,
    maximum_verified: 0, maximum_rate: null, attainable: false });
  assert.deepEqual(completionLimit([negative, item('completed', 'verified'), item('completed', 'insufficient_data'),
    item('failed'), item('partial', 'verified')]), { answerable: 4, threshold: 0.90, minimum_verified: 4,
    maximum_verified: 1, maximum_rate: 0.25, attainable: false });
});

test('the completion target includes 90% and rounds the minimum count up', () => {
  const generated = (n, verified) => Array.from({ length: n }, (_, i) => ({ cohort: 'answerable',
    expected: i < verified ? { status: 'completed', outcome: 'verified' } : { status: 'partial', outcome: 'partial' } }));
  assert.equal(completionLimit(generated(10, 9)).attainable, true);
  assert.equal(completionLimit(generated(11, 10)).attainable, true);
  assert.equal(completionLimit(generated(11, 9)).minimum_verified, 10);
  assert.equal(completionLimit(generated(11, 9)).attainable, false);
});

test('the completion limit needs no native addon and cannot replace a strict evaluation', async () => {
  const args = ['--no-addons', 'bench/verified.mjs', '--check-completion-limit'];
  await assert.rejects(command(process.execPath, args, { cwd: root }),
    error => {
      assert.equal(error.code, 1);
      assert.equal(error.stderr, '');
      assert.deepEqual(JSON.parse(error.stdout), { fixture_sha256: fixtureSha256, completion_limit: frozenLimit });
      return true;
    });
  await assert.rejects(command(process.execPath, [...args, '--require-completion'], { cwd: root }), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /Usage:/);
    return true;
  });
});

test('the preview checks its own ceiling without DuckDB and rejects conflicting flags', async () => {
  const { fixtureSha256: sha } = await import('../bench/preview-fixtures.mjs');
  const args = ['--no-addons', 'bench/verified.mjs', '--preview', '--check-completion-limit'];
  const { stdout, stderr } = await command(process.execPath, args, { cwd: root });
  assert.equal(stderr, '');
  assert.deepEqual(JSON.parse(stdout), { fixture_sha256: sha, completion_limit: {
    answerable: 168, threshold: 0.90, minimum_verified: 152, maximum_verified: 160,
    maximum_rate: 160 / 168, attainable: true,
  } });
  for (const extra of ['--preview', '--require-completion']) {
    await assert.rejects(command(process.execPath, [...args, extra], { cwd: root }), error => {
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /Usage:/);
      return true;
    });
  }
});

test('the strict preview verifies both transports without counting partial answers as completed', async () => {
  const preview = await import('../bench/preview-fixtures.mjs');
  const { stdout, stderr } = await command(process.execPath, ['bench/verified.mjs', '--preview'], { cwd: root });
  assert.equal(stderr, '');
  const report = JSON.parse(stdout);
  assert.deepEqual(report.fixture, { version: preview.fixtureVersion, sha256: preview.fixtureSha256,
    seed: preview.seed, tasks: 188 });
  assert.deepEqual(report.completion_limit, completionLimit(preview.cases));
  assert.equal(report.deterministic_gates_met, true);
  assert.equal(report.measured_gates_met, true);
  assert.equal(report.run.alternating_route_order, true);
  const incomplete = preview.cases.filter(({ cohort, expected }) =>
    cohort === 'answerable' && expected.status === 'partial').map(entry => entry.id);
  for (const [name, route] of [['sdk', report.routes.sdk], ['mcp', report.routes.mcp]]) {
    assert.equal(route.correct, 188);
    assert.deepEqual(route.failure_cases, []);
    assert.deepEqual(route.business_answer_errors, []);
    assert.deepEqual(route.answerable_completion, { tasks: 168, verified: 160, rate: 160 / 168, incomplete });
    assert.deepEqual(route.cohorts.negative, { tasks: 20, correct: 20, incorrect: 0, partial: 6, accuracy: 1 });
    assert.deepEqual(route.error_counts, { ACCESS_DENIED: 2, INVALID_GRAIN: 2 });
    assert.equal(route.normalized_errors, name === 'mcp' ? 2 : 0);
    assert.deepEqual(route.wall_clock.samples.map(item => [item.id, item.reads]),
      preview.cases.map(item => [item.id, item.expected.queries]));
    assert.equal(route.operator_reads.observed, 882);
    assert.equal(route.operator_reads.mismatches, 0);
    assert.deepEqual(route.evidence.query, { expected: 880, published: 880, verified: 880 });
    assert.equal(route.evidence.numerical.verified, 1031);
    for (const counts of Object.values(route.evidence.numerical.by_kind)) {
      assert.equal(counts.expected, counts.published);
      assert.equal(counts.verified, counts.published);
    }
    assert.deepEqual(route.detection.overall, { tasks: 64, tp: 96, fp: 0, fn: 0, tn: 2584,
      eligible: 2680, positives: 96, negatives: 2584, predicted_positives: 96, precision: 1, recall: 1, fpr: 0 });
    const gates = route.measured_gates.strata_with_positives;
    assert.equal(Object.keys(gates).length, 8);
    for (const [stratum, row] of Object.entries(route.detection.by_stratum)) {
      assert.equal(row.fpr, 0);
      assert.equal(Object.hasOwn(gates, stratum), row.positives > 0);
      if (!row.positives) continue;
      assert.deepEqual(gates[stratum].precision, { observed: 1, threshold: 0.85, met: true });
      assert.deepEqual(gates[stratum].recall, { observed: 1, threshold: 0.80, met: true });
    }
  }
  assert.doesNotMatch(stdout, /INSERT INTO|CREATE TABLE|Hidden|session_id|query_fingerprint|baseline_period|"claims":\s*\[/);
});

test('compare both native B4 routes to synthetic slots without crediting external evidence', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'akidb-a-comparison-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const profile = { model: 'test', model_revision: 'fixture-1', prompt_sha256: '1'.repeat(64),
    hardware_sha256: '2'.repeat(64), runtime_sha256: '3'.repeat(64), b2_tools_sha256: '4'.repeat(64),
    b3_tools_sha256: '5'.repeat(64), max_tokens: 1000, timeout_ms: 5000, repetitions: 2 };
  const { operator } = prepareHandoff(profile);
  const { entries } = recoverHandoff(operator);
  await writeFile(join(folder, 'operator'), JSON.stringify(operator));
  for (const group of ['B2', 'B3']) {
    const b2 = group === 'B2';
    const observations = [...entries].flatMap(([task_id, entry]) => [1, 2].map(repetition => {
      const { queries, ...answer } = entry.expected;
      const correct = entry.id === 'orders-1' && (b2 || repetition === 2);
      return { task_id, repetition, trace_sha256: task_id,
        answer: correct ? answer : null,
        measures: { workflow_ms: correct && b2 && repetition === 1 ? 6000 : 1,
          queries: 1, tool_calls: 1, input_tokens: 2, output_tokens: 3, scanned_bytes: 4 } };
    }));
    await writeFile(join(folder, group), JSON.stringify({
      format: 'akidb-a-verified-observations-v1', challenge_sha256: operator.challenge_sha256, group, profile,
      tools_sha256: b2 ? profile.b2_tools_sha256 : profile.b3_tools_sha256,
      implementation: b2 ? 'bounded-duckdb-sql' : '55d87e4214205b9e5c98d4f27b237ff9397dc2ea',
      duckdb: 'v2.0.0', node_api: '2.0.0-r.1', observations,
    }));
  }
  const { stdout } = await command(process.execPath, ['bench/verified-handoff.mjs', 'compare',
    ...['operator', 'B3', 'B2'].map(file => join(folder, file))], { cwd: root });
  const { answer_pairs, comparison_to_B4: comparison, groups } = JSON.parse(stdout);
  assert.deepEqual(answer_pairs, { B2_only: 1, B3_only: 0, both: 1, neither: 242 });
  assert.equal(groups.B2.evidence_verified, false);
  assert.equal(groups.B2.business_correct, 2);
  assert.equal(groups.B2.correct, 1);
  assert.equal(groups.B2.over_budget, 1);
  assert.equal(comparison.b4_repetitions_per_route, 1);
  assert.deepEqual(comparison.b4_completion_limit, frozenLimit);
  assert.equal(comparison.b4_measured_gates_met, false);
  for (const route of [comparison.sdk, comparison.mcp]) {
    assert.deepEqual(route.B2, { B2_only: 0, B4_only: 242, both: 2, neither: 0 });
    assert.deepEqual(route.B3, { B3_only: 0, B4_only: 243, both: 1, neither: 0 });
    assert.equal(route.b4_answers_correct, 122);
    assert.equal(route.b4_verified_full_answers, 93);
    assert.equal(route.b4_reads, 515);
  }
});

test('run the frozen B4 receipt over both local transports', async () => {
  const { stdout, stderr } = await command(process.execPath, ['bench/verified.mjs'], { cwd: root });
  assert.equal(stderr, '');
  const report = JSON.parse(stdout);
  assert.deepEqual(report.fixture, { version: fixtureVersion, sha256: fixtureSha256, seed, tasks: cases.length });
  assert.equal(report.mode, 'deterministic');
  assert.deepEqual(report.completion_limit, frozenLimit);
  assert.equal(report.group, 'B4');
  assert.match(report.model.sha256, /^[a-f0-9]{64}$/);
  assert.equal(report.model.llm, null);
  assert.equal(report.run.external_traffic, false);
  assert.equal(report.run.repetitions_per_task_per_route, 1);
  assert.equal(report.baselines.B2.status, 'unavailable');
  assert.equal(report.baselines.B3.status, 'unavailable');
  assert.equal(report.comparison_gates.query_reduction_vs_B3, 'unavailable');
  assert.equal(report.deterministic_gates_met, true);
  assert.equal(report.measured_gates_met, false);

  for (const [name, route] of Object.entries(report.routes)) {
    assert.equal(route.tasks, 122);
    assert.equal(route.correct, 122);
    assert.deepEqual(route.business_answer_errors, []);
    assert.equal(route.cohorts.answerable.correct, 108);
    assert.equal(route.cohorts.answerable.partial, 15);
    assert.equal(route.cohorts.negative.partial, 3);
    assert.equal(route.status_counts.partial, 18);
    assert.deepEqual(route.answerable_completion, { tasks: 108, verified: 93, rate: 93 / 108,
      incomplete: cases.filter(item => item.cohort === 'answerable' && item.expected.outcome === 'partial')
        .map(item => item.id) });
    assert.deepEqual(route.measured_gates.answerable_completion, { observed: 93 / 108, threshold: 0.90, met: false });
    assert.equal(route.cohorts.negative.correct, 14);
    assert.deepEqual(route.failure_cases, []);
    assert.deepEqual(route.error_counts, { ACCESS_DENIED: 1, INVALID_GRAIN: 1 });
    assert.equal(route.error_cases.length, 2);
    const denied = route.error_cases.find(item => item.id === 'dimension-denied');
    assert.equal(denied.observed.status, 'rejected');
    assert.equal(denied.observed.error, 'ACCESS_DENIED');
    assert.equal(denied.observed.wire_error, name === 'mcp' ? 'UNKNOWN_DIMENSION' : 'ACCESS_DENIED');
    assert.equal(route.normalized_errors, name === 'mcp' ? 1 : 0);

    assert.equal(route.operator_reads.observed, 515);
    assert.equal(route.measured_gates.complete_task_evidence.met, true);
    assert.equal(route.operator_reads.mismatches, 0);
    assert.deepEqual(route.wall_clock.samples.map(item => item.id), cases.map(item => item.id));
    assert.equal(route.wall_clock.samples.reduce((sum, trial) => sum + trial.reads, 0), 515);
    assert.deepEqual(route.evidence.query, { expected: 514, published: 514, verified: 514 });
    assert.equal(route.evidence.numerical.verified, 579);
    assert.deepEqual(route.evidence.numerical.by_kind.series_methods, { expected: 46, published: 46, verified: 46 });
    for (const counts of Object.values(route.evidence.numerical.by_kind)) {
      assert.equal(counts.verified, counts.published);
      assert.equal(counts.published, counts.expected);
    }
    assert.deepEqual(route.detection.overall, { tasks: 46, tp: 72, fp: 0, fn: 0, tn: 1365,
      eligible: 1437, positives: 72, negatives: 1365, predicted_positives: 72, precision: 1, recall: 1, fpr: 0 });
    for (const result of Object.values(route.detection.by_stratum)) {
      assert.equal(result.tp + result.fn, result.positives);
      assert.equal(result.fp + result.tn, result.negatives);
      assert.equal(result.precision, result.positives ? 1 : null);
      assert.equal(result.recall, result.positives ? 1 : null);
      assert.equal(result.fpr, result.negatives ? 0 : null);
    }
    for (const stats of [route.wall_clock.overall, ...Object.values(route.wall_clock.by_scenario)]) {
      assert.ok(stats.samples > 0);
      assert.ok(Number.isFinite(stats.p50_ms) && stats.p50_ms > 0);
      assert.ok(Number.isFinite(stats.p95_ms) && stats.p95_ms >= stats.p50_ms);
      assert.ok(Number.isFinite(stats.p99_ms) && stats.p99_ms >= stats.p95_ms);
    }
  }
  assert.doesNotMatch(stdout, /INSERT INTO|CREATE TABLE|Excluded|session_id|query_fingerprint|baseline_period|"claims":\s*\[/);
});

test('show benchmark usage without opening the database', async () => {
  const { stdout, stderr } = await command(process.execPath, ['bench/verified.mjs', '--help'], { cwd: root });
  assert.equal(stderr, '');
  assert.match(stdout, /Usage: node bench\/verified\.mjs/);
});

test('matched coverage scores reject missing, duplicated and substituted tasks and unverified evidence', () => {
  const trials = pairs.flatMap(({ full, gap }, i) => i % 2 ? [gap, full] : [full, gap]).map(entry => {
    const { status, outcome, series } = entry.expected;
    const { positive, negative } = series.denominators;
    const counts = { series_summaries: 1, series_methods: 1, trends: 1, anomalies: positive, changes: series.changes.length };
    return { entry, id: entry.id, cohort: entry.cohort, reads: 2, elapsed_ms: 1, observed: { status, outcome },
      grade: { correct: true, evidence: { verified: 2, published: 2 }, detection: { tp: positive, tn: negative, fp: 0, fn: 0 } },
      answer: { correct: true }, numerical: { expected: counts, published: { ...counts } } };
  });
  assert.equal(summarizeCoverage(trials).correct_pairs, 120);
  for (const bad of [trials.slice(1), trials.toReversed(), trials.with(0, trials[1]),
    trials.with(0, { ...trials[0], entry: structuredClone(trials[0].entry) })]) {
    assert.throws(() => summarizeCoverage(bad), /coverage task/);
  }
  trials[0].reads++;
  trials[1].observed.outcome = 'verified';
  trials[2].grade.evidence.verified--;
  trials[4].numerical.published.trends--;
  trials[6].grade.detection.out_of_scope = 1;
  const score = summarizeCoverage(trials);
  assert.equal(score.correct_pairs, 116);
  assert.deepEqual([...score.full.failures, ...score.gap.failures].map(row => row.reason).sort(),
    ['DETECTION', 'NUMERICAL_EVIDENCE', 'OWNER_READS', 'QUERY_EVIDENCE', 'STATUS']);
});

test('the coverage diagnostic keeps missing days separate from verified completions on both routes', async () => {
  const script = 'bench/verified-coverage.mjs';
  await assert.rejects(command(process.execPath, ['--no-addons', script, '--require-completion'], { cwd: root }),
    error => error.code === 1 && error.stdout === '' && /Usage/.test(error.stderr));
  const { stdout, stderr } = await command(process.execPath, [script], { cwd: root });
  assert.equal(stderr, '');
  const report = JSON.parse(stdout);
  assert.equal(report.format, 'akidb-a-day-coverage-report-v1');
  assert.equal(report.mode, 'supplemental');
  assert.equal(report.fixture.sha256, coverageSha256);
  assert.equal(report.passed, true);
  assert.ok(!Object.hasOwn(report, 'measured_gates_met'));
  assert.equal(report.run.alternating_pair_order && report.run.alternating_route_order, true);
  for (const route of [report.routes.sdk, report.routes.mcp]) {
    assert.equal(route.correct_pairs, 120);
    for (const [member, tp, tn, numerical_records] of [[route.full, 144, 4896, 528], [route.gap, 120, 4800, 496]]) {
      assert.equal(member.correct, 120);
      assert.deepEqual(member.failures, []);
      assert.equal(member.reads, 240);
      assert.deepEqual(member.verified, { query_records: 240, numerical_records });
      const d = member.detection;
      assert.deepEqual([d.tp, d.tn, d.fp, d.fn, d.eligible], [tp, tn, 0, 0, tp + tn]);
      assert.equal(member.samples.length, 120);
      assert.ok(member.samples.every(item => Number.isFinite(item.elapsed_ms) && item.elapsed_ms >= 0));
    }
  }
});
