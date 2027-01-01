// Licensed under the Apache License, Version 2.0.

// Verify receipts from trusted runners against the checkout being promoted.
// This checks consistency and duration. Operators still attest native execution.
import '../src/node-version.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { createHistogram } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import metadata from '../package.json' with { type: 'json' };
import { durationTargets, isPinnedEngine, requireDurationTarget } from './native-engine.mjs';
import { qualificationManifest } from './qualification-manifest.mjs';
import { extendedHours, hour, releaseHours, soakMode } from './soak-duration.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const encoded = value => digest(JSON.stringify(value));
const matrices = new Map([[soakMode(releaseHours), releaseHours], [soakMode(extendedHours), extendedHours]]);
const { files, sdk_sha256: sdk } = qualificationManifest();

const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const positiveTime = value => Number.isFinite(value) && value > 0;
const version = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

function checkWaveTimes(report) {
  const { n, total, p50, p95, p99, max } = report.wave_ms;
  assert.equal(n, report.counts.waves);
  assert.ok([total, p50, p95, p99, max].every(positiveTime));
  assert.ok(p50 <= p95 && p95 <= p99 && p99 <= max);
  assert.ok((n - 1) * report.wave_interval_ms <= report.last_wave_end_ms + 1);
  assert.ok(total <= report.last_wave_end_ms + 1);

  const bin = createHistogram();
  // The histogram reports the top of each bin. Recover the lower edge
  // before comparing quantiles with the sum of raw, non-overlapping times.
  bin.record(Math.ceil((report.max_wave_gap_ms + 1) * 1e6));
  assert.ok(max <= bin.max / 1e6);
  let lower = 0, upper = 0, lastLow = 0, lastRank = 0;
  for (const [percent, ms] of [[50, p50], [95, p95], [99, p99], [100, max]]) {
    bin.reset();
    bin.record(Math.round(ms * 1e6));
    assert.equal(bin.max / 1e6, ms);
    // The rank can round either way. At least n-ceil(rank)+1 samples
    // reach the lower edge and at least floor(rank) fit the upper edge.
    const rank = n * percent / 100;
    lower += (n - Math.ceil(rank) + 1) * (bin.min - lastLow);
    upper += (Math.floor(rank) - lastRank) * bin.max;
    lastLow = bin.min;
    lastRank = Math.floor(rank);
  }
  const measured = Math.round(total * 1e6);
  assert.ok(Number.isSafeInteger(measured) && lower <= measured && measured <= upper);
}

function inspect(path) {
  assert.ok(statSync(path).size <= 1024 * 1024);
  const bytes = readFileSync(path);
  const report = JSON.parse(bytes);
  const { machine, before, counts, runtime } = report;
  const platform = machine.platform + '-' + machine.arch;
  for (const key of ['platform', 'arch', 'os', 'kernel', 'machine', 'cpu']) {
    assert.ok(typeof machine[key] === 'string' && machine[key].trim().length);
  }
  for (const key of ['logical_cpus', 'available_parallelism', 'memory_bytes']) {
    assert.ok(positiveInteger(machine[key]));
  }
  if (machine.platform === 'win32') assert.match(machine.os, /^Windows\b/i);
  if (machine.platform === 'darwin') assert.match(machine.os, /^macOS \d+/);
  assert.equal(report.workload, 'embedded-run-soak-v4');
  assert.equal(report.route, 'local DuckDB and private run materialization');
  assert.deepEqual(report.capacity, { max_concurrent: 1, max_queued: 3, cache_bytes: 65_536 });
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
  assert.match(versions.process.node, version);
  assert.ok(Number(versions.process.node.split('.')[0]) >= 26);
  assert.equal(versions.sqlite, versions.process.sqlite);
  assert.match(versions.sqlite, version);

  const duration = report.requested_ms;
  const qualifiedHours = matrices.get(report.mode);
  const pinned = isPinnedEngine(versions.native, platform);
  assert.equal(report.pinned_engine, pinned);
  assert.ok(Number.isSafeInteger(duration) && duration > 0);
  if (qualifiedHours) {
    assert.equal(duration, qualifiedHours * hour);
    requireDurationTarget(machine, versions.native);
  } else if (report.mode === 'trial') {
    assert.ok(duration % hour === 0 && duration < extendedHours * hour && duration !== releaseHours * hour);
  } else {
    assert.ok(report.mode === 'smoke' && duration % 1000 === 0 && duration <= hour);
  }
  assert.equal(report.completed_4h, qualifiedHours === releaseHours);
  assert.equal(report.completed_24h, qualifiedHours === extendedHours);
  for (const key of ['started', 'finished']) assert.equal(new Date(report[key]).toISOString(), report[key]);
  assert.equal(Date.parse(report.finished) - Date.parse(report.started), report.elapsed_wall_ms);
  assert.ok(positiveTime(report.elapsed_monotonic_ms));
  assert.ok(report.elapsed_monotonic_ms >= duration && report.elapsed_wall_ms >= duration);
  assert.ok(Math.abs(report.elapsed_monotonic_ms - report.elapsed_wall_ms) < 5000);
  assert.ok(positiveTime(report.max_wave_gap_ms) && report.max_wave_gap_ms < 30_000);
  assert.ok(positiveTime(report.last_wave_end_ms) && report.max_wave_gap_ms <= report.last_wave_end_ms);
  const finalDelay = report.elapsed_monotonic_ms - report.last_wave_end_ms;
  assert.ok(finalDelay >= 0 && finalDelay < 30_000);
  assert.equal(report.probe_interval_ms, 60_000);
  assert.equal(report.wave_interval_ms, 100);
  const { waves, probes } = counts;
  assert.ok(Number.isSafeInteger(waves) && Number.isSafeInteger(probes) && waves > probes);
  assert.ok(probes >= Math.max(1, Math.floor(duration / report.probe_interval_ms)));
  // Each probe precedes a completed wave. The final pacing wait can cross
  // another minute without running that minute's probe.
  assert.ok(probes <= Math.ceil(report.last_wave_end_ms / report.probe_interval_ms));
  assert.ok(report.last_wave_end_ms <= waves * report.max_wave_gap_ms + 1);
  checkWaveTimes(report);
  assert.equal(counts.wave_grants, waves * 4);
  assert.equal(counts.wave_sql_reads, waves * 2 + probes * 2);
  assert.equal(counts.rebuild_comparisons, probes * 6);
  assert.equal(counts.snapshots, probes * 2);
  assert.equal(counts.incremental, probes * 4);
  assert.equal(counts.refresh_grants, probes * 19);
  assert.equal(counts.analysis_sessions, probes * 2);
  assert.equal(counts.analysis_sql_reads, probes * 16);
  assert.equal(counts.evidence_reads, probes);
  assert.equal(counts.denied_replays, probes);
  for (const field of ['expected_timeouts', 'refresh_cancelled', 'access_denied', 'isolated_reads', 'reopens']) {
    assert.equal(counts[field], probes);
  }
  for (const field of ['active', 'queued', 'refused', 'cancelled', 'timed_out', 'failed']) {
    assert.equal(runtime[field], 0);
  }
  assert.equal(runtime.completed, waves * 4);
  assert.equal(runtime.hits, 2 * (waves - probes));
  assert.equal(runtime.misses, 2 * probes);
  // One small entry per workspace. A policy change replaces the old
  // revision without evicting anything to make room.
  assert.equal(runtime.cache_entries, 2);
  assert.equal(runtime.evictions, 0);
  assert.equal(runtime.peak_active, 1);
  assert.equal(runtime.peak_queued, 3);
  assert.ok(Number.isFinite(runtime.queue_wait_ms) && runtime.queue_wait_ms >= 0);
  // The queue drains before each pacing delay and each refresh probe.
  const busy = report.wave_ms.total;
  assert.ok(runtime.queue_wait_ms <= Math.ceil(busy * runtime.peak_queued));
  assert.equal(runtime.state, 'ready');
  // The runtime charges three SHA-256 hex strings plus the serialized rows per entry.
  assert.ok(positiveInteger(runtime.cache_bytes) && runtime.cache_bytes >= runtime.cache_entries * (3 * 64 + 1));
  assert.ok(runtime.cache_bytes <= report.capacity.cache_bytes);
  assert.ok(positiveInteger(report.peak_store_bytes) && report.peak_store_bytes <= 1024 * 1024);
  assert.ok(positiveInteger(report.peak_heap_bytes) && positiveInteger(report.peak_rss_kib));
  for (const time of [report.cpu_us.user, report.cpu_us.system]) {
    assert.ok(Number.isSafeInteger(time) && time >= 0);
  }
  assert.deepEqual(report.observed_limits, {
    threads: '2', memory_limit: '128.0 MiB', temp_directory: '', max_temp_directory_size: '0 bytes',
    enable_external_access: 'false', autoload_known_extensions: 'false',
    autoinstall_known_extensions: 'false', lock_configuration: 'true',
  });
  return { platform, os: machine.os, node: versions.node, mode: report.mode,
    native: versions.native, pinned_engine: pinned,
    completed_4h: report.completed_4h, completed_24h: report.completed_24h, requests: runtime.completed, probes, sha256: digest(bytes) };
}

let step = 'arguments';
try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { inspect: { type: 'boolean' }, hours: { type: 'string' } },
  });
  assert.ok(positionals.length > 0 && !(values.inspect && values.hours !== undefined));
  const hours = values.hours ?? String(releaseHours);
  assert.ok([String(releaseHours), String(extendedHours)].includes(hours));
  const engines = new Map();
  const reports = positionals.map((path, i) => {
    step = 'receipt ' + (i + 1);
    const report = inspect(path);
    if (engines.has(report.platform)) assert.deepEqual(report.native, engines.get(report.platform));
    engines.set(report.platform, report.native);
    return report;
  });
  if (!values.inspect) {
    step = 'native platform matrix';
    assert.deepEqual(reports.map(r => r.platform).sort(), durationTargets);
    for (const report of reports) {
      step = report.platform;
      assert.equal(report.mode, soakMode(Number(hours)));
    }
  }
  console.log(JSON.stringify({ mode: values.inspect ? 'inspection' : 'duration-check',
    sdk_sha256: sdk, platform_durations_verified: !values.inspect,
    duration_hours: values.inspect ? null : Number(hours), reports }));
} catch {
  console.error(JSON.stringify({ error: 'SOAK_VERIFICATION_FAILED', step,
    usage: 'node scripts/qualify-soak.mjs [--inspect | --hours 4|24] receipt.json ...' }));
  process.exitCode = 1;
}
