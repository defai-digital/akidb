// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHistogram } from 'node:perf_hooks';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const driver = fileURLToPath(new URL('../bench/soak.mjs', import.meta.url));
const verifier = fileURLToPath(new URL('../scripts/qualify-soak.mjs', import.meta.url));
const invoke = (path, ...args) => spawnSync(process.execPath, [path, ...args], { encoding: 'utf8', timeout: 30_000 });

test('soak inspection rejects internally contradictory duration and engine receipts', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'akidb-a-qualification-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const run = invoke(driver, '--seconds', '2');
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const path = join(directory, 'receipt.json');
  const original = JSON.parse(run.stdout);
  assert.equal(original.workload, 'embedded-run-soak-v2');
  assert.equal(original.counts.analysis_sessions, 2);
  assert.equal(original.counts.analysis_sql_reads, 8);
  assert.equal(original.counts.denied_replays, 1);
  assert.equal(original.counts.evidence_reads, 1);
  assert.match(original.before.files['bench/soak-analysis.mjs'], /^[a-f0-9]{64}$/);
  assert.ok(original.wave_ms.p99 >= original.wave_ms.p95 && original.wave_ms.p99 <= original.wave_ms.max);
  assert.ok(original.wave_ms.total > 0 && original.wave_ms.total <= original.elapsed_monotonic_ms);
  await writeFile(path, run.stdout);
  const inspection = invoke(verifier, '--inspect', path);
  assert.equal(inspection.status, 0, inspection.stderr);

  function moduleVersions(report, edit) {
    const { files, versions } = report.before;
    edit(versions);
    report.before.sha256 = createHash('sha256').update(JSON.stringify({ files, versions })).digest('hex');
    report.after = structuredClone(report.before);
  }

  for (const [name, edit] of [
    ['more measured wave time than the entire run can contain', report => {
      const waves = 100_000;
      const { probes } = report.counts;
      const bin = createHistogram();
      bin.record(10_000_000);
      const p50 = bin.percentile(50) / 1e6;
      assert.ok(waves * p50 / 4 > report.elapsed_monotonic_ms);
      Object.assign(report.counts, { waves, wave_grants: waves * 4, wave_sql_reads: waves * 2 + probes * 2 });
      Object.assign(report.runtime, { completed: waves * 4, hits: 2 * (waves - probes) });
      report.wave_ms = { n: waves, total: waves * 10, p50, p95: p50, p99: p50, max: p50 };
    }],
    ['elapsed time cannot contain the stated pacing', report => {
      const waves = Math.ceil(report.elapsed_monotonic_ms / report.wave_interval_ms) + 2;
      const { probes } = report.counts;
      Object.assign(report.counts, { waves, wave_grants: waves * 4, wave_sql_reads: waves * 2 + probes * 2 });
      Object.assign(report.runtime, { completed: waves * 4, hits: 2 * (waves - probes) });
      const bin = createHistogram();
      bin.record(1_000_000);
      const ms = bin.max / 1e6;
      report.wave_ms = { n: waves, total: waves, p50: ms, p95: ms, p99: ms, max: ms };
      report.runtime.queue_wait_ms = waves;
    }],
    ['sum below the histogram minimum', report => {
      report.runtime.queue_wait_ms = 0;
      report.wave_ms.total = 0.000001;
    }],
    ['sum above the histogram maximum', report => {
      const bin = createHistogram();
      bin.record(1_000_000);
      const ms = bin.max / 1e6;
      Object.assign(report.wave_ms, { total: report.wave_ms.n * 2, p50: ms, p95: ms, p99: ms, max: ms });
      report.runtime.queue_wait_ms = 0;
    }],
    ['missing tail latency', report => { delete report.wave_ms.p99; }],
    ['reversed tail percentiles', report => { report.wave_ms.p99 = report.wave_ms.p95 / 2; }],
    ...['analysis_sessions', 'analysis_sql_reads', 'denied_replays', 'evidence_reads']
      .map(key => ['missing count for ' + key, report => { delete report.counts[key]; }]),
    ['an absent SQLite runtime version', report => moduleVersions(report, versions => {
      delete versions.sqlite;
      delete versions.process.sqlite;
    })],
    ['a malformed Node runtime version', report => moduleVersions(report, versions => {
      versions.node = 'v24.not-a-version';
      versions.process.node = '24.not-a-version';
    })],
    ['an empty SQLite version', report => moduleVersions(report, versions => {
      versions.sqlite = versions.process.sqlite = '';
    })],
  ]) await t.test(name, async () => {
    const report = structuredClone(original);
    edit(report);
    await writeFile(path, JSON.stringify(report));
    const denied = invoke(verifier, '--inspect', path);
    assert.equal(denied.status, 1, 'Inspector accepted inconsistent qualification evidence');
    assert.equal(JSON.parse(denied.stderr).error, 'SOAK_VERIFICATION_FAILED');
  });
});
