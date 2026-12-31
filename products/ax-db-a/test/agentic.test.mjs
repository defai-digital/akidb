// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildReport, freezeManifest, measurements, observationFormat } from '../bench/agentic-framework.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const answers = {
  by_region: [{ region: 'r1', orders: '10', sales: '9.20' }],
  by_region_month: [{ region: 'r1', month: '2025-01-01', orders: '10', sales: '9.20' }],
  month_to_date: [{ day: '2025-01-01', month_sales: '9.20' }],
  distinct_accounts: [{ region: 'r1', accounts: '4' }],
  sparse_region_day: [{ region: 'r19', day: '2025-11-02', orders: '2', sales: '1.00' }],
};
function nativeReceipt() {
  return {
    workload: 'akidb-a-sql-baseline-v1',
    release: { tag: 'v2.5.0', commit: '55d87e4214205b9e5c98d4f27b237ff9397dc2ea' },
    fixture: { id: 'sales-skew-exact-v1', sha256: digest('fixture implementation') },
    machine: { arch: 'arm64' }, settings: { threads: '2' }, versions: { duckdb: '2.0.0' }, verified: true,
    results: [{
      rows: 100_000, fixture_sha256: digest('fixture data'), builds: [{
        repetition: 1, generation_ms: 5, b1: { build_ms: 15 }, maintenance: { build_ms: 12 },
      }],
      plans: Object.fromEntries(Object.entries(answers).map(([id, rows]) => [id, {
        task_sha256: digest(id), expected_sha256: digest(JSON.stringify(rows)),
        question: { columns: Object.keys(rows[0]) },
        b0: { route: 'facts', cold_ms: [5], hot_ms: [2, 3] },
        b1: { route: id === 'distinct_accounts' ? 'facts' : 'rollup', cold_ms: [3], hot_ms: [1, 2] },
      }])),
    }],
  };
}

function batchFor(frozen, group, mode = 'llm') {
  const { fixtures, tasks } = frozen.manifest;
  const { id, fixture_sha256 } = fixtures[0];
  const observations = tasks.map(task => ({
    fixture_id: id,
    task_id: task.id,
    repetition: 1,
    ...(task.columns ? { outcome: 'answered', rows: structuredClone(answers[task.id]) }
      : { outcome: 'refused', reason: task.reason }),
    evidence_sha256: fixture_sha256,
    measures: {
      ...Object.fromEntries(measurements.map(key => [key, null])),
      workflow_ms: 90, queries: 2, input_tokens: mode === 'llm' ? 30 : 0, output_tokens: mode === 'llm' ? 12 : 0,
    },
  }));
  return {
    format: observationFormat, manifest_sha256: frozen.manifest_sha256, group, mode, implementation: 'offline-test',
    duckdb_version: '2.0.0', machine: { arch: 'arm64' }, concurrency: 1, repetition_count: 1, observations,
    model: mode === 'llm' ? { id: 'test-model', version: 'pinned' } : null,
    prompt_sha256: mode === 'llm' ? digest('common frozen prompt') : null,
    budget: { timeout_ms: 1000, max_queries: 10, max_tokens: mode === 'llm' ? 100 : 0 },
  };
}

test('freeze the native fixture and tasks independently of measurements', () => {
  const native = nativeReceipt();
  const initial = freezeManifest(native);
  native.started = 'other time';
  native.results[0].plans.by_region.b0.hot_ms = [100, 200];
  assert.deepEqual(freezeManifest(native), initial);
  const copy = freezeManifest(native);
  copy.manifest.tasks[0].columns.pop();
  assert.deepEqual(freezeManifest(native), initial);
  native.results[0].plans.by_region.expected_sha256 = digest('different result');
  assert.notEqual(freezeManifest(native).manifest_sha256, initial.manifest_sha256);
  const missingSetup = structuredClone(native);
  delete missingSetup.results[0].builds[0].maintenance;
  assert.throws(() => freezeManifest(missingSetup), /missing setup or maintenance/);
  native.verified = false;
  assert.throws(() => freezeManifest(native), /verified.*receipt/);
});

test('report native timings, actual fallback and unavailable agentic groups', () => {
  const report = buildReport(nativeReceipt());
  assert.deepEqual(report.groups.B0.results[0].plans.by_region.hot_ms, [2, 3]);
  assert.equal(report.groups.B1.results[0].plans.distinct_accounts.route, 'facts');
  assert.equal(report.groups.B1.results[0].setup_trials[0].build.build_ms, 15);
  assert.equal(report.groups.B1.results[0].setup_trials[0].maintenance.build_ms, 12);
  assert.deepEqual(report.groups.B0.results[0].setup_trials[0], { repetition: 1, generation_ms: 5 });
  for (const group of ['B2', 'B3', 'B4']) assert.equal(report.groups[group].availability, 'unavailable');
  assert.equal(report.comparisons.b2_b3.status, 'unavailable');
});

test('score exact decimal answers, refusals, evidence, budgets and missing trials', () => {
  const native = nativeReceipt();
  const b2 = batchFor(freezeManifest(native), 'B2');
  b2.observations[0].rows = [{ sales: '9.20', orders: '10', region: 'r1' }];
  b2.observations[1].rows[0].sales = '9.2';
  b2.observations[2].evidence_sha256 = digest('different fixture');
  b2.observations[3].measures.queries = 11;
  b2.observations.pop();
  const run = buildReport(native, [b2]).groups.B2.runs[0];
  assert.deepEqual(run.scoring, [
    { type: 'answerable', correct: 2, scheduled: 5 },
    { type: 'unanswerable', correct: 1, scheduled: 2 },
  ]);
  assert.deepEqual(run.trials.filter(trial => trial.grade !== 'correct').map(trial => trial.grade),
    ['incorrect_answer', 'fixture_evidence_mismatch', 'budget_exceeded']);
  assert.equal(run.missing, 1);
  assert.deepEqual(run.costs.cold_query_ms, { measured: 0, unknown: 6 });
  assert.deepEqual(run.costs.workflow_ms, { measured: 6, unknown: 0, min: 90, p50: 90, p95: 90, p99: 90, max: 90 });
});

test('match only full model cohorts with explicit comparable measurements', () => {
  const native = nativeReceipt();
  const frozen = freezeManifest(native);
  const b2 = batchFor(frozen, 'B2');
  const b3 = batchFor(frozen, 'B3');
  const b4 = batchFor(frozen, 'B4', 'deterministic');
  const report = buildReport(native, [b2, b3, b4]);
  assert.equal(report.comparisons.b2_b3.status, 'matched');
  assert.deepEqual(report.comparisons.b2_b3.comparable_costs,
    ['workflow_ms', 'queries', 'input_tokens', 'output_tokens']);
  assert.deepEqual(report.groups.B4.unavailable_modes, ['llm']);
  assert.equal(report.comparisons.b2_b4_llm.status, 'unavailable');
  b3.model.version = 'different';
  assert.equal(buildReport(native, [b2, b3]).comparisons.b2_b3.status, 'incomparable');
  b3.model.version = 'pinned';
  b3.prompt_sha256 = digest('different prompt');
  assert.equal(buildReport(native, [b2, b3]).comparisons.b2_b3.status, 'incomparable');
  b3.prompt_sha256 = b2.prompt_sha256;
  b3.observations.pop();
  assert.equal(buildReport(native, [b2, b3]).comparisons.b2_b3.status, 'incomparable');
});

test('reject mismatched identity, duplicate observations and omitted cost fields', () => {
  const native = nativeReceipt();
  const frozen = freezeManifest(native);
  const batch = batchFor(frozen, 'B2');
  assert.throws(() => buildReport(native, [{ ...batch, manifest_sha256: digest('other') }]), /different frozen manifest/);
  assert.throws(() => buildReport(native, [batch, batch]), /Duplicate observations/);

  assert.throws(() => buildReport(native, [{ ...batch, repetition_count: Number.MAX_SAFE_INTEGER }]),
    /Too many scheduled observations/);

  const duplicate = structuredClone(batch);
  duplicate.observations.push(structuredClone(duplicate.observations[0]));
  assert.throws(() => buildReport(native, [duplicate]), /Duplicate fixture/);

  delete batch.observations[0].measures.model_cost_microusd;
  assert.throws(() => buildReport(native, [batch]), /Invalid outcome or cost measurements/);
});

test('CLI emits a manifest and accepts offline observation receipts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'akidb-a-agentic-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'native.json');
  const artifact = join(dir, 'observations.json');
  const native = nativeReceipt();
  await writeFile(path, JSON.stringify(native));
  const cli = fileURLToPath(new URL('../bench/agentic.mjs', import.meta.url));
  const run = args => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  const missing = run([]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--native PATH is required/);
  const manifest = run(['--native', path, '--manifest-only']);
  assert.equal(manifest.status, 0, manifest.stderr);
  const frozen = JSON.parse(manifest.stdout);
  assert.deepEqual(frozen, freezeManifest(native));
  await writeFile(artifact, JSON.stringify(batchFor(frozen, 'B2')));
  const compared = run(['--native', path, '--observations', artifact]);
  assert.equal(compared.status, 0, compared.stderr);
  assert.equal(JSON.parse(compared.stdout).groups.B2.runs[0].scoring[0].correct, 5);
});
