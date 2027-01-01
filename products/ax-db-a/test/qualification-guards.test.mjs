// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHistogram } from 'node:perf_hooks';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isPinnedEngine } from '../scripts/native-engine.mjs';
import { releaseDurations } from '../scripts/release-durations.mjs';
import { extendedHours, hour, releaseHours, soakMode } from '../scripts/soak-duration.mjs';
import pins from '../scripts/native-pins.json' with { type: 'json' };
import lock from '../package-lock.json' with { type: 'json' };

const driver = fileURLToPath(new URL('../bench/soak.mjs', import.meta.url));
const runner = fileURLToPath(new URL('../scripts/run-soak.mjs', import.meta.url));
const verifier = fileURLToPath(new URL('../scripts/qualify-soak.mjs', import.meta.url));
const invoke = (path, ...args) => spawnSync(process.execPath, [path, ...args], { encoding: 'utf8', timeout: 30_000 });

test('offline verification covers each locked build and distinguishes a rebuild of the same source', () => {
  const prefix = 'node_modules/@duckdb/node-bindings-';
  const targets = Object.keys(lock.packages).filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
  assert.deepEqual(Object.keys(pins).sort(), targets.sort());
  for (const target of targets) {
    const platform = target.replace(/-musl$/, '');
    const { addon_sha256, library_sha256 } = pins[target];
    const native = { target, source_id: 'd54cbbe3df', addon_sha256, library_sha256 };
    assert.equal(isPinnedEngine(native, platform), true);
    assert.equal(isPinnedEngine({ ...native, source_id: '0000000000' }, platform), false);
    assert.equal(isPinnedEngine({ ...native, library_sha256: '0'.repeat(64) }, platform), false);
    assert.equal(isPinnedEngine({ ...native, addon_sha256: '0'.repeat(64) }, platform), false);
    assert.throws(() => isPinnedEngine(native, platform + '-other'));
  }
});

test('soak runner retains evidence and never reuses an existing run directory', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'akidb-a-soak-runner-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, 'smoke run');
  const read = async (root, file) => JSON.parse(await readFile(join(root, file), 'utf8'));

  const success = invoke(runner, '--seconds', '2', '--output', output);
  assert.equal(success.status, 0, success.stderr);
  const receipt = await read(output, 'soak.json');
  assert.equal(receipt.mode, 'smoke');
  assert.equal(receipt.completed_4h, false);
  assert.equal(receipt.completed_24h, false);
  const inspection = await read(output, 'inspection.json');
  assert.equal(inspection.platform_durations_verified, false);
  assert.equal(inspection.reports[0].sha256,
    createHash('sha256').update(await readFile(join(output, 'soak.json'))).digest('hex'));
  assert.deepEqual(await read(output, 'result.json'), {
    soak: { exit_code: 0, signal: null }, inspection: { exit_code: 0, signal: null },
  });
  assert.match(await readFile(join(output, 'soak.log'), 'utf8'), /"elapsed_ms":\d+,"waves":/);

  const duplicate = invoke(runner, '--seconds', '3', '--output', output);
  assert.equal(duplicate.status, 1);
  assert.equal(JSON.parse(duplicate.stderr).reason, 'EEXIST');
  assert.deepEqual(await read(output, 'soak.json'), receipt);

  const failedOutput = join(directory, 'failed run');
  const failure = invoke(runner, '--hours', '25', '--output', failedOutput);
  assert.equal(failure.status, 1);
  assert.equal((await read(failedOutput, 'soak.json')).failure, 'arguments');
  assert.deepEqual(await read(failedOutput, 'result.json'), {
    soak: { exit_code: 1, signal: null }, inspection: null,
  });
  await assert.rejects(readFile(join(failedOutput, 'inspection.json')), { code: 'ENOENT' });
});

test('soak inspection rejects internally contradictory duration and engine receipts', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'akidb-a-qualification-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const run = invoke(driver, '--seconds', '2');
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const path = join(directory, 'receipt.json');
  const original = JSON.parse(run.stdout);
  assert.equal(original.workload, 'embedded-run-soak-v4');
  const native = original.before.versions.native;
  assert.equal(original.pinned_engine, isPinnedEngine(native));
  assert.match(original.before.files['scripts/native-engine.mjs'], /^[a-f0-9]{64}$/);
  assert.match(original.before.files['scripts/native-pins.json'], /^[a-f0-9]{64}$/);
  assert.ok(!run.stdout.includes('node_modules'));
  assert.equal(original.counts.analysis_sessions, 2);
  assert.equal(original.counts.analysis_sql_reads, 16);
  assert.equal(original.counts.denied_replays, 1);
  assert.equal(original.counts.evidence_reads, 1);
  assert.match(original.before.files['bench/soak-analysis.mjs'], /^[a-f0-9]{64}$/);
  assert.ok(original.wave_ms.p99 >= original.wave_ms.p95 && original.wave_ms.p99 <= original.wave_ms.max);
  assert.ok(original.wave_ms.total > 0 && original.wave_ms.total <= original.elapsed_monotonic_ms);
  await writeFile(path, run.stdout);
  const inspection = invoke(verifier, '--inspect', path);
  assert.equal(inspection.status, 0, inspection.stderr);
  const [summary] = JSON.parse(inspection.stdout).reports;
  assert.equal(summary.pinned_engine, original.pinned_engine);
  assert.deepEqual(summary.native, native);

  function moduleVersions(report, edit) {
    const { files, versions } = report.before;
    edit(versions);
    report.before.sha256 = createHash('sha256').update(JSON.stringify({ files, versions })).digest('hex');
    report.after = structuredClone(report.before);
  }

  await t.test('a local rebuild can be inspected separately without mixing engine identities', async () => {
    const local = structuredClone(original);
    moduleVersions(local, v => { v.native.library_sha256 = 'a'.repeat(64); });
    local.pinned_engine = false;
    const rebuilt = join(directory, 'rebuild.json');
    await writeFile(rebuilt, JSON.stringify(local));
    const result = invoke(verifier, '--inspect', rebuilt);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).reports[0].pinned_engine, false);
    assert.equal(invoke(verifier, '--inspect', path, rebuilt).status, 1);
    assert.equal(invoke(verifier, '--inspect', rebuilt, path).status, 1);
  });

  // Synthetic inputs stay in the test directory. The original smoke has exactly one probe.
  function withActivity(waves, probes) {
    const r = structuredClone(original);
    const bin = createHistogram();
    bin.record(10_000_000);
    const ms = bin.max / 1e6;
    r.wave_ms = { n: waves, total: waves * 10, p50: ms, p95: ms, p99: ms, max: ms };
    Object.assign(r.runtime, { completed: 4 * waves, misses: 2 * probes, hits: 2 * (waves - probes) });
    for (const key of Object.keys(r.counts)) r.counts[key] *= probes;
    Object.assign(r.counts, { waves, wave_grants: 4 * waves, wave_sql_reads: 2 * waves + 2 * probes });
    return r;
  }

  await t.test('only a wave after the hour can account for a 61st recovery probe', async () => {
    const file = join(directory, 'boundary.json');
    for (const [probes, lastWave, expected] of [
      [60, 3_599_930, 0],
      [61, 3_599_930, 1],
      [61, 3_600_000, 1],
      [61, 3_600_223, 0],
    ]) {
      const r = withActivity(34_753, probes);
      r.mode = 'trial';
      r.requested_ms = 3_600_000;
      r.elapsed_wall_ms = 3_600_056;
      r.elapsed_monotonic_ms = 3_600_224;
      r.finished = new Date(Date.parse(r.started) + r.elapsed_wall_ms).toISOString();
      r.last_wave_end_ms = lastWave;
      r.max_wave_gap_ms = 2_018;
      await writeFile(file, JSON.stringify(r));
      const result = invoke(verifier, '--inspect', file);
      assert.equal(result.status, expected, `probes=${probes}, last wave=${lastWave}: ${result.stderr}`);
    }
  });

  await t.test('the offline matrix requires the exact pinned build on each native target', async () => {
    async function fixture(name, platform, arch, os, target = platform + '-' + arch, rebuilt = false, hours = releaseHours) {
      const r = withActivity(hours * 36_000, hours * 60);
      r.mode = soakMode(hours);
      r.completed_4h = hours === releaseHours;
      r.completed_24h = hours === extendedHours;
      r.requested_ms = r.elapsed_wall_ms = r.elapsed_monotonic_ms = hours * hour;
      r.finished = new Date(Date.parse(r.started) + r.requested_ms).toISOString();
      Object.assign(r.machine, { platform, arch, os });
      r.pinned_engine = !rebuilt;
      r.last_wave_end_ms = r.elapsed_monotonic_ms - 90;
      r.max_wave_gap_ms = 100;
      moduleVersions(r, v => {
        const { addon_sha256, library_sha256 } = pins[target];
        v.native = { target, source_id: 'd54cbbe3df', addon_sha256, library_sha256 };
        if (rebuilt) v.native.library_sha256 = 'f'.repeat(64);
      });
      const file = join(directory, name + '.json');
      await writeFile(file, JSON.stringify(r));
      return file;
    }
    const mac = await fixture('darwin-arm64', 'darwin', 'arm64', 'macOS 27.0');
    const linux = await fixture('linux-x64', 'linux', 'x64', 'Ubuntu 24.04.1 LTS');
    const win = await fixture('win32-x64', 'win32', 'x64', 'Windows Server 2025');
    for (const files of [[mac, linux, win], [win, linux, mac]]) {
      const result = invoke(verifier, ...files);
      assert.equal(result.status, 0, result.stderr);
      const summary = JSON.parse(result.stdout);
      assert.equal(summary.platform_durations_verified, true);
      assert.equal(summary.duration_hours, releaseHours);
    }
    const extended = await Promise.all([
      fixture('extended-mac', 'darwin', 'arm64', 'macOS 28.1', undefined, false, extendedHours),
      fixture('extended-linux', 'linux', 'x64', 'Ubuntu 24.04.1 LTS', undefined, false, extendedHours),
      fixture('extended-win', 'win32', 'x64', 'Windows Server 2025', undefined, false, extendedHours),
    ]);
    const extendedResult = invoke(verifier, '--hours', String(extendedHours), ...extended);
    assert.equal(extendedResult.status, 0, extendedResult.stderr);
    assert.equal(JSON.parse(extendedResult.stdout).duration_hours, extendedHours);
    assert.equal(invoke(verifier, ...extended).status, 1);
    assert.equal(invoke(verifier, '--hours', String(extendedHours), mac, linux, win).status, 1);
    assert.equal(invoke(verifier, mac, extended[1], win).status, 1);
    for (const other of [
      await fixture('wrong', 'linux', 'x64', 'Ubuntu 24.04', 'win32-x64'),
      await fixture('unsupported', 'linux', 'x64', 'Ubuntu 22.04'),
      await fixture('musl', 'linux', 'x64', 'Ubuntu 24.04', 'linux-x64-musl'),
      await fixture('rebuilt', 'linux', 'x64', 'Ubuntu 24.04', 'linux-x64', true),
      mac,
    ]) assert.equal(invoke(verifier, mac, other, win).status, 1);
    const oldOS = await fixture('old', 'darwin', 'arm64', 'macOS 26.9');
    assert.equal(invoke(verifier, '--inspect', oldOS).status, 1);

    const sdk = original.before.sdk_sha256;
    const hashes = releaseDurations(sdk, directory);
    for (const [platform, file] of [['darwin-arm64', mac], ['linux-x64', linux], ['win32-x64', win]]) {
      assert.equal(hashes[platform], createHash('sha256').update(await readFile(file)).digest('hex'));
    }
    assert.throws(() => releaseDurations('0'.repeat(64), directory));
    assert.throws(() => releaseDurations(sdk, join(directory, 'missing')));
    const saved = await readFile(mac);
    await copyFile(linux, mac);
    await writeFile(linux, saved);
    assert.throws(() => releaseDurations(sdk, directory), 'Swapped filenames');
    await copyFile(mac, linux);
    await copyFile(path, mac);
    assert.throws(() => releaseDurations(sdk, directory), 'Short smoke passed as native duration');
  });

  for (const [name, edit] of [
    ['an older workload without binary provenance', r => { r.workload = 'embedded-run-soak-v2'; }],
    ['an older workload without two-branch diagnosis', r => { r.workload = 'embedded-run-soak-v3'; }],
    ['the older single-path analysis read count', r => { r.counts.analysis_sql_reads = r.counts.probes * 8; }],
    ['missing last completion time', r => { delete r.last_wave_end_ms; }],
    ['last completion after shutdown', r => { r.last_wave_end_ms = r.elapsed_monotonic_ms + 1; }],
    ['an unmeasured pause after the final wave', r => {
      r.elapsed_wall_ms += 30_000;
      r.elapsed_monotonic_ms += 30_000;
      r.finished = new Date(Date.parse(r.finished) + 30_000).toISOString();
      r.max_wave_gap_ms = r.last_wave_end_ms;
    }],
    ['missing engine verdict', r => { delete r.pinned_engine; }],
    ['an incorrect pin verdict', r => { r.pinned_engine = !r.pinned_engine; }],
    ['a missing engine identity', r => moduleVersions(r, v => { delete v.native; })],
    ['native code changed during run', r => { r.after.versions.native.source_id = 'aaaaaaaaaa'; }],
    ...[
      ['source_id', 'bad-id'], ['target', 'constructor'], ['target', [native.target]],
      ['addon_sha256', 'a'.repeat(63)], ['library_sha256', ['a'.repeat(64)]], ['path', '/private/path'],
    ].map(([key, value]) => ['invalid native ' + key, r => moduleVersions(r, v => { v.native[key] = value; })]),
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
    ['a retired Node runtime', report => moduleVersions(report, versions => {
      versions.node = 'v25.9.0';
      versions.process.node = '25.9.0';
    })],
    ['a malformed Node runtime version', report => moduleVersions(report, versions => {
      versions.node = 'v26.not-a-version';
      versions.process.node = '26.not-a-version';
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
