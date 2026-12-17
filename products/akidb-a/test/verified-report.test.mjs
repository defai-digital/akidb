// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { cases, fixtureSha256, fixtureVersion, seed } from '../bench/verified-fixtures.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const command = promisify(execFile);

test('run the frozen B4 receipt over both local transports', async () => {
  const { stdout, stderr } = await command(process.execPath, ['bench/verified.mjs'], { cwd: root });
  assert.equal(stderr, '');
  const report = JSON.parse(stdout);
  assert.deepEqual(report.fixture, { version: fixtureVersion, sha256: fixtureSha256, seed, tasks: cases.length });
  assert.equal(report.mode, 'deterministic');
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
    assert.equal(route.cohorts.answerable.correct, 108);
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
