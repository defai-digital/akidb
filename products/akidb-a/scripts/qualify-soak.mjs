// Licensed under the Apache License, Version 2.0.

// Verify receipts from trusted runners against the checkout being promoted.
// This checks consistency and duration. Operators still attest native execution.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { parseArgs } from 'node:util';
import metadata from '../package.json' with { type: 'json' };

const root = new URL('../', import.meta.url);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const encoded = value => digest(JSON.stringify(value));
const hour = 3_600_000;
const targets = ['darwin-arm64', 'linux-x64', 'win32-x64'];
const SDK = [
  'index.mjs', 'bin/akidb-a.mjs', 'package.json', 'package-lock.json',
  ...readdirSync(root).filter(k => k.endsWith('.d.mts')),
  ...readdirSync(new URL('src/', root)).filter(k => k.endsWith('.mjs')).map(k => 'src/' + k),
].sort();
const files = Object.fromEntries(
  [...SDK, 'bench/soak.mjs', 'test/support/duckdb.mjs', 'test/support/runs.mjs']
    .map(path => [path, digest(readFileSync(new URL(path, root)))]));
const sdk = encoded(SDK.map(path => [path, files[path]]));

function inspect(path) {
  assert.ok(statSync(path).size <= 1024 * 1024);
  const bytes = readFileSync(path);
  const report = JSON.parse(bytes);
  const { machine, before, counts, runtime } = report;
  const platform = machine.platform + '-' + machine.arch;
  assert.equal(report.workload, 'embedded-run-soak-v1');
  assert.ok(report.verified === true && report.unchanged === true && report.closed === true);
  assert.ok(!Object.hasOwn(report, 'failure'));
  assert.deepEqual(before, report.after);
  assert.deepEqual(before.files, files);
  assert.equal(before.sdk_sha256, sdk);
  assert.equal(before.package_lock_sha256, files['package-lock.json']);
  const { versions } = before;
  assert.equal(before.sha256, encoded({ files, versions }));
  assert.equal(versions.sdk, metadata.version);
  assert.equal(versions.node_api, metadata.peerDependencies['@duckdb/node-api']);
  assert.equal(versions.duckdb, 'v' + versions.node_api.split('-')[0]);
  assert.equal(versions.node, 'v' + versions.process.node);
  assert.ok(Number(versions.process.node.split('.')[0]) >= 24);
  assert.equal(versions.sqlite, versions.process.sqlite);

  const duration = report.requested_ms;
  const candidate = report.mode === 'candidate-24h';
  assert.ok(Number.isSafeInteger(duration) && duration > 0);
  if (candidate) assert.equal(duration, 24 * hour);
  else if (report.mode === 'trial') assert.ok(duration % hour === 0 && duration < 24 * hour);
  else assert.ok(report.mode === 'smoke' && duration % 1000 === 0 && duration <= hour);
  assert.equal(report.completed_24h, candidate);
  assert.equal(Date.parse(report.finished) - Date.parse(report.started), report.elapsed_wall_ms);
  assert.ok(report.elapsed_monotonic_ms >= duration && report.elapsed_wall_ms >= duration);
  assert.ok(Math.abs(report.elapsed_monotonic_ms - report.elapsed_wall_ms) < 5000);
  assert.ok(report.max_wave_gap_ms > 0 && report.max_wave_gap_ms < 30_000);
  assert.equal(report.probe_interval_ms, 60_000);
  assert.equal(report.wave_interval_ms, 100);
  const { waves, probes } = counts;
  assert.ok(Number.isSafeInteger(waves) && Number.isSafeInteger(probes) && waves > probes);
  assert.ok(probes >= Math.max(1, Math.floor(duration / report.probe_interval_ms)));
  assert.equal(report.wave_ms.n, waves);
  assert.equal(counts.wave_grants, waves * 4);
  assert.equal(counts.wave_sql_reads, waves * 2 + probes * 2);
  assert.equal(counts.rebuild_comparisons, probes * 6);
  assert.equal(counts.snapshots, probes * 2);
  assert.equal(counts.incremental, probes * 4);
  assert.equal(counts.refresh_grants, probes * 19);
  for (const field of ['expected_timeouts', 'refresh_cancelled', 'access_denied', 'isolated_reads', 'reopens']) {
    assert.equal(counts[field], probes);
  }
  for (const field of ['active', 'queued', 'refused', 'cancelled', 'timed_out', 'failed']) {
    assert.equal(runtime[field], 0);
  }
  assert.equal(runtime.completed, waves * 4);
  assert.equal(runtime.hits, 2 * (waves - probes));
  assert.equal(runtime.misses, 2 * probes);
  assert.equal(runtime.peak_active, 1);
  assert.equal(runtime.peak_queued, 3);
  assert.ok(runtime.cache_bytes <= 65_536 && report.peak_store_bytes <= 1024 * 1024);
  assert.deepEqual(report.observed_limits, {
    threads: '2', memory_limit: '128.0 MiB', temp_directory: '', max_temp_directory_size: '0 bytes',
    enable_external_access: 'false', autoload_known_extensions: 'false',
    autoinstall_known_extensions: 'false', lock_configuration: 'true',
  });
  return { platform, os: machine.os, node: versions.node, mode: report.mode,
    completed_24h: candidate, requests: runtime.completed, probes, sha256: digest(bytes) };
}

let step = 'arguments';
try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { inspect: { type: 'boolean' } } });
  assert.ok(positionals.length > 0);
  const reports = positionals.map((path, i) => {
    step = 'receipt ' + (i + 1);
    return inspect(path);
  });
  if (!values.inspect) {
    step = 'native platform matrix';
    assert.deepEqual(reports.map(r => r.platform).sort(), targets);
    for (const report of reports) {
      step = report.platform;
      assert.ok(report.completed_24h);
      if (report.platform === 'darwin-arm64') assert.ok(Number(/^macOS (\d+)/.exec(report.os)?.[1]) >= 26);
      if (report.platform === 'linux-x64') assert.match(report.os, /^Ubuntu 24\.04\b/);
    }
  }
  console.log(JSON.stringify({ mode: values.inspect ? 'inspection' : 'duration-check',
    sdk_sha256: sdk, platform_durations_verified: !values.inspect, reports }));
} catch {
  console.error(JSON.stringify({ error: 'SOAK_VERIFICATION_FAILED', step,
    usage: 'node scripts/qualify-soak.mjs [--inspect] receipt.json ...' }));
  process.exitCode = 1;
}
