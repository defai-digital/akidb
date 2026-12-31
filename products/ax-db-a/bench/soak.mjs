// Licensed under the Apache License, Version 2.0.

// Local embedded route only. Emit bounded, aggregate evidence, even on failure.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism, cpus, machine, release, totalmem, version } from 'node:os';
import { join } from 'node:path';
import { createHistogram } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { isPinnedEngine, loadedNative, nativeSource, requireDurationTarget } from '../scripts/native-engine.mjs';
import { qualificationManifest } from '../scripts/qualification-manifest.mjs';
import { extendedHours, hour, releaseHours, soakMode } from '../scripts/soak-duration.mjs';
import { limits, loadEngine, withDirect, withFixture } from '../test/support/duckdb.mjs';
import { expected, host, request, seed, snapshot } from '../test/support/runs.mjs';
import { analysisSeed, probeAnalysis } from './soak-analysis.mjs';

const root = new URL('../', import.meta.url);
const digest = input => createHash('sha256').update(input).digest('hex');
const capacity = { max_concurrent: 1, max_queued: 3, cache_bytes: 65_536 };
const period = 60_000;
const pace = 100;
const evidence = {
  workload: 'embedded-run-soak-v4', route: 'local DuckDB and private run materialization',
  verified: false, completed_4h: false, completed_24h: false, capacity, wave_interval_ms: pace, probe_interval_ms: period,
};
const counts = evidence.counts = {
  waves: 0, wave_grants: 0, wave_sql_reads: 0, probes: 0, expected_timeouts: 0,
  refresh_grants: 0, refresh_cancelled: 0, access_denied: 0, isolated_reads: 0,
  snapshots: 0, incremental: 0, rebuild_comparisons: 0, reopens: 0,
  analysis_sessions: 0, evidence_reads: 0, denied_replays: 0, analysis_sql_reads: 0,
};
let phase = 'arguments';
let interrupted = false;
let sdk;
process.once('SIGINT', () => { interrupted = true; });
process.once('SIGTERM', () => { interrupted = true; });

function options() {
  const option = { type: 'string', multiple: true };
  const { values } = parseArgs({
    options: { hours: option, seconds: option, progress: { type: 'boolean', multiple: true } },
  });
  const { hours = [], seconds = [], progress = [] } = values;
  assert.ok(hours.length + seconds.length === 1 && progress.length <= 1);
  if (hours.length) assert.ok(/^([1-9]|1\d|2[0-4])$/.test(hours[0]));
  else assert.ok(/^[1-9]\d{0,3}$/.test(seconds[0]) && Number(seconds[0]) <= 3600);
  const requestedHours = hours.length ? Number(hours[0]) : undefined;
  evidence.mode = soakMode(requestedHours);
  evidence.requested_ms = hours.length ? requestedHours * hour : Number(seconds[0]) * 1000;
  return progress.length === 1;
}

function machineInfo() {
  const processors = cpus();
  const info = {
    platform: process.platform, arch: process.arch, machine: machine(), kernel: release(),
    os: version(), device_model: null, cpu: processors[0]?.model, logical_cpus: processors.length,
    available_parallelism: availableParallelism(), memory_bytes: totalmem(),
  };
  const command = (file, args) => execFileSync(file, args, {
    windowsHide: true, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  // Read product names only. Never collect host names, hardware serials or user IDs.
  if (process.platform === 'darwin') {
    info.os = 'macOS ' + command('/usr/bin/sw_vers', ['-productVersion']);
    info.device_model = command('/usr/sbin/sysctl', ['-n', 'hw.model']);
  } else if (process.platform === 'linux') {
    const device = ['/sys/class/dmi/id/product_name', '/proc/device-tree/model'].find(existsSync);
    if (device) info.device_model = readFileSync(device, 'utf8').replaceAll('\0', '').trim();
    if (existsSync('/etc/os-release')) {
      const pretty = readFileSync('/etc/os-release', 'utf8').match(/^PRETTY_NAME=(.*)$/m);
      if (pretty) info.os = pretty[1].replace(/^"|"$/g, '');
    }
  } else if (process.platform === 'win32') {
    const reg = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe');
    const model = command(reg, ['query', 'HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS', '/v', 'SystemProductName']);
    info.device_model = model.match(/SystemProductName\s+REG_SZ\s+(.+)$/i)?.[1] ?? null;
  }
  return info;
}

function manifest(engine, source) {
  const { files, sdk_sha256, package_lock_sha256 } = qualificationManifest();
  const version = file => JSON.parse(readFileSync(file, 'utf8')).version;
  const api = createRequire(import.meta.url).resolve('@duckdb/node-api/package.json');
  const versions = {
    node: process.version, sqlite: process.versions.sqlite, duckdb: engine.api.version(), native: loadedNative(source),
    node_api: version(api), sdk: version(new URL('package.json', root)), process: { ...process.versions },
  };
  assert.equal(versions.node_api, engine.versions.node_api);
  const lock = JSON.parse(readFileSync(new URL('package-lock.json', root), 'utf8'));
  assert.equal(versions.node_api, lock.packages['node_modules/@duckdb/node-api'].version);
  return {
    files, versions, sdk_sha256, package_lock_sha256,
    sha256: digest(JSON.stringify({ files, versions })),
  };
}

const base = {
  workspace_id: 'changes', run_id: 'one', revision: 1n, agent_id: 'ops', model_id: 'A',
  completed_at: '2026-11-02 00:00:00', outcome: 'succeeded',
};
const correction = { ...base, revision: 3n, model_id: 'B', outcome: 'failed' };
const history = [
  base, { ...base, revision: 2n, run_id: 'two', outcome: 'failed' }, correction, correction,
  { workspace_id: base.workspace_id, run_id: base.run_id, revision: 4n, deleted: true },
  { ...base, revision: 5n, model_id: null },
];
const rollup = { ...request, rollup: true };

async function initialize(connection) {
  (await connection.run(seed + analysisSeed + `
    INSERT INTO agent_runs
      SELECT 'bulk', i, 1, 'ops', IF(i % 10 < 8, 'A', 'B'), '2026-11-02',
             IF(i % 5 = 0, 'failed', 'succeeded')
      FROM range(10000) AS r(i)`)).closeSync();
  for (const row of history) {
    // A tombstone is a nonterminal latest revision for the SQL reference.
    (await connection.run('INSERT INTO agent_runs VALUES (?, ?, ?, ?, ?, ?, ?)', [
      row.workspace_id, row.run_id, row.revision, row.agent_id ?? null,
      row.model_id ?? null, row.completed_at ?? null, row.outcome ?? null,
    ])).closeSync();
  }
}

function clients(runtime, read) {
  const tracked = (...args) => {
    counts.wave_sql_reads++;
    return read(...args);
  };
  function owner(workspace_id, cache) {
    return runtime.host({
      authorize() {
        counts.wave_grants++;
        const reuse = cache && {
          principal_id: 'reader', policy_version: String(counts.probes),
          source_version: 'fixture-v1', data_revision: '1',
        };
        return host(tracked, { workspace_id, ...(cache && { reuse }) }).authorize();
      },
    });
  }
  const first = owner('cedar', true);
  const second = owner('CEDAR', true);
  const bulk = owner('bulk', false);
  const profile = owner('cedar', false);
  const { dataset, mode, budget, period } = request;
  return async function wave(cold) {
    const [a, b, groups, days] = await Promise.all([
      sdk.analyzeRuns(request, first), sdk.analyzeRuns(request, second),
      sdk.analyzeRuns(rollup, bulk), sdk.profileRuns({ dataset, mode, budget, period, field: 'day' }, profile),
    ]);
    for (const result of [a, b]) assert.equal(result.cache, cold ? 'miss' : 'hit');
    assert.deepEqual(a.rows, expected);
    assert.deepEqual(b.rows, [{ model_id: 'foreign', success_rate: '0.00000000', run_count: '1' }]);
    assert.deepEqual(groups.rows, [
      { model_id: 'A', grouping_id: '0', run_count: '8000', success_rate: '0.75000000' },
      { model_id: 'B', grouping_id: '0', run_count: '2000', success_rate: '1.00000000' },
      { model_id: null, grouping_id: '1', run_count: '10000', success_rate: '0.80000000' },
    ]);
    assert.deepEqual(days.rows, [
      { day: '2026-11-01', run_count: '1' }, { day: '2026-11-02', run_count: '8' },
      { day: '2026-11-30', run_count: '1' },
    ]);
    assert.equal(days.profile.run_count, '10');
    counts.waves++;
  };
}

async function probe(filename, read) {
  // The deadline includes validation and admission. Leave room for a cold
  // process to reach the stalled permit before testing its abort signal.
  const deadline = { ...request, budget: { ...request.budget, timeout_ms: 250 } };
  let abortCode;
  await assert.rejects(sdk.analyzeRuns(deadline, {
    authorize: (_, signal) => new Promise(resolve => signal.addEventListener('abort', () => {
      abortCode = signal.reason?.code;
      resolve(null);
    }, { once: true })),
  }), { code: 'TIMEOUT' });
  assert.equal(abortCode, 'TIMEOUT');
  counts.expected_timeouts++;

  phase = 'refresh-probe';
  const grant = {
    ...host(read).authorize(), source_id: 'stream-' + counts.probes, workspace_id: base.workspace_id,
    principal_id: 'reader', policy_version: 'p1',
  };
  let denyAt = 0;
  const open = () => sdk.openRunMaterialization({
    filename, request: rollup, max_events: 16, max_storage_bytes: 1024 * 1024,
    authorize: () => ++counts.refresh_grants === denyAt ? null : grant,
  });
  let chart = await open();
  try {
    let published;
    for (const [i, event] of history.entries()) {
      const position = BigInt(i + 1);
      const target = {
        source_id: grant.source_id, workspace_id: grant.workspace_id, version: 1, complete: true,
        snapshot_id: 'target-' + position, position, cutoff_revision: event.revision,
      };
      const prior = grant.snapshot;
      grant.snapshot = { ...snapshot, id: target.snapshot_id, position, cutoff_revision: event.revision };
      grant.readSnapshot = () => ({ ...target, rows: history.slice(0, i + 1), row_count: position });
      grant.readChanges = from => i === history.length - 1 ? null : {
        ...target, from_snapshot_id: from.id, after: from.position, row_count: 1n,
        rows: [{ ...event, position }],
      };
      if (i === 1 || i === 2) {
        const cancel = new AbortController();
        const changes = grant.readChanges;
        if (i === 1) {
          // Interrupt after a change was staged, while requesting the next page.
          grant.readChanges = from => ({
            ...changes(from), rows: (async function* () { yield [{ ...event, position }]; cancel.abort(); })(),
          });
          await assert.rejects(chart.refresh(cancel.signal), { code: 'CANCELLED' });
          counts.refresh_cancelled++;
        } else {
          denyAt = counts.refresh_grants + 2;
          await assert.rejects(chart.refresh(), { code: 'ACCESS_DENIED' });
          counts.access_denied++;
        }
        grant.readChanges = changes;
        const next = grant.snapshot;
        grant.snapshot = prior;
        assert.deepEqual((await chart.read()).rows, published.rows);
        grant.snapshot = next;
      }
      published = await chart.refresh();
      const rebuilt = await sdk.analyzeRuns(rollup, host(read, {
        workspace_id: grant.workspace_id, snapshot: grant.snapshot,
      }));
      assert.deepEqual(published.rows, rebuilt.rows);
      assert.deepEqual(published.source, rebuilt.source);
      assert.equal(published.position, String(position));
      assert.equal(published.method, i && i < history.length - 1 ? 'incremental' : 'snapshot');
      if (published.method === 'incremental') counts.incremental++;
      else counts.snapshots++;
      counts.rebuild_comparisons++;
    }
    chart.close();
    chart = await open();
    grant.principal_id = 'different';
    await assert.rejects(chart.read(), { code: 'INCOMPLETE_SOURCE' });
    counts.isolated_reads++;
    grant.principal_id = 'reader';
    assert.deepEqual(await chart.refresh(), { ...published, method: 'current' });
    counts.reopens++;
  } finally {
    chart.close();
  }
  phase = 'analysis-probe';
  const analysis = await probeAnalysis(sdk, read);
  counts.analysis_sessions += analysis.sessions;
  counts.evidence_reads += analysis.evidence_reads;
  counts.denied_replays += analysis.denied_replays;
  counts.analysis_sql_reads += analysis.sql_reads;
  counts.probes++;
}

async function soak(engine, file, read, progress) {
  phase = 'engine-settings';
  const settings = Object.keys(limits).map(key => `current_setting('${key}')::VARCHAR AS ${key}`);
  const [observed] = await read(`SELECT ${settings.join(', ')}`, []);
  assert.deepEqual({ ...observed }, { ...limits, memory_limit: '128.0 MiB', max_temp_directory_size: '0 bytes' });
  evidence.observed_limits = observed;
  const runtime = sdk.createAnalyticsRuntime(capacity);
  const wave = clients(runtime, read);
  const latency = createHistogram();
  let totalWaveNs = 0n;
  const usage = process.cpuUsage();
  const started = Date.now();
  const start = performance.now();
  const offset = () => performance.now() - start;
  let last = 0;
  let nextProbe = 0;
  evidence.started = new Date(started).toISOString();
  evidence.max_wave_gap_ms = 0;
  evidence.peak_heap_bytes = 0;
  evidence.peak_store_bytes = 0;
  try {
    do {
      const tick = offset();
      const cold = tick >= nextProbe;
      if (cold) {
        phase = 'manifest';
        const source = await nativeSource(read, engine.api.version());
        assert.equal(manifest(engine, source).sha256, evidence.before.sha256);
        phase = 'timeout-probe';
        await probe(file + '.sqlite', read);
        evidence.peak_store_bytes = Math.max(evidence.peak_store_bytes, statSync(file + '.sqlite').size);
        nextProbe += period;
      }
      phase = 'mixed-wave';
      const begin = process.hrtime.bigint();
      await wave(cold);
      const duration = process.hrtime.bigint() - begin;
      totalWaveNs += duration;
      latency.record(duration);
      evidence.peak_heap_bytes = Math.max(evidence.peak_heap_bytes, process.memoryUsage().heapUsed);
      const elapsed = offset();
      phase = 'clock-continuity';
      evidence.max_wave_gap_ms = Math.max(evidence.max_wave_gap_ms, elapsed - last);
      assert.ok(evidence.max_wave_gap_ms < 30_000 && Math.abs(Date.now() - started - elapsed) < 5000);
      last = elapsed;
      if (progress && cold) process.stderr.write(JSON.stringify({ elapsed_ms: Math.floor(elapsed), ...counts }) + '\n');
      if (interrupted) throw new Error();
      // Keep starts at least one interval apart even if a timer fires early.
      const next = tick + pace;
      let rest;
      while (!interrupted && (rest = next - offset()) > 0) await delay(Math.ceil(rest));
      // Even a short smoke must exercise a hit after the initial cold probe.
    } while (counts.waves <= counts.probes ||
      offset() < evidence.requested_ms || Date.now() - started < evidence.requested_ms);
  } finally {
    const end = Date.now();
    evidence.finished = new Date(end).toISOString();
    evidence.elapsed_wall_ms = end - started;
    evidence.elapsed_monotonic_ms = offset();
    evidence.last_wave_end_ms = last;
    evidence.cpu_us = process.cpuUsage(usage);
    evidence.peak_rss_kib = process.resourceUsage().maxRSS;
    evidence.wave_ms = { n: latency.count, total: Number(totalWaveNs) / 1e6,
      p50: latency.percentile(50) / 1e6, p95: latency.percentile(95) / 1e6,
      p99: latency.percentile(99) / 1e6, max: latency.max / 1e6 };
    evidence.runtime = runtime.health();
    await runtime.close();
    evidence.closed = runtime.health().state === 'closed';
  }
  phase = 'evidence';
  const { probes, waves } = counts;
  const health = evidence.runtime;
  assert.ok(!interrupted && waves > probes && probes >= Math.max(1, Math.floor(evidence.requested_ms / period)));
  assert.ok(evidence.elapsed_wall_ms >= evidence.requested_ms && evidence.elapsed_monotonic_ms >= evidence.requested_ms);
  assert.ok(Math.abs(evidence.elapsed_wall_ms - evidence.elapsed_monotonic_ms) < 5000);
  assert.ok(evidence.elapsed_monotonic_ms - last < 30_000);
  assert.equal(counts.wave_grants, waves * 4);
  assert.equal(counts.wave_sql_reads, waves * 2 + probes * 2);
  assert.equal(counts.rebuild_comparisons, probes * history.length);
  assert.equal(counts.snapshots, probes * 2);
  assert.equal(counts.incremental, probes * (history.length - 2));
  assert.equal(counts.refresh_grants, probes * (history.length * 2 + 7));
  assert.equal(counts.analysis_sessions, probes * 2);
  assert.equal(counts.analysis_sql_reads, probes * 16);
  assert.equal(counts.evidence_reads, probes);
  assert.equal(counts.denied_replays, probes);
  for (const key of ['expected_timeouts', 'reopens', 'access_denied', 'refresh_cancelled', 'isolated_reads']) {
    assert.equal(counts[key], probes);
  }
  assert.equal(health.completed, waves * 4);
  assert.equal(health.hits, (waves - probes) * 2);
  assert.equal(health.misses, probes * 2);
  assert.equal(health.failed + health.refused + health.cancelled + health.timed_out + health.active + health.queued, 0);
  assert.ok(evidence.closed && health.peak_active === 1 && health.peak_queued === 3);
  assert.ok(health.cache_bytes <= capacity.cache_bytes && evidence.peak_store_bytes <= 1024 * 1024);
  assert.deepEqual(await read('SELECT * FROM duckdb_temporary_files()', []), []);
}

async function run() {
  const progress = options();
  phase = 'environment';
  assert.ok(Number(process.versions.node.split('.')[0]) >= 24);
  evidence.machine = machineInfo();
  const engine = loadEngine();
  phase = 'manifest';
  const initial = qualificationManifest();
  sdk = await import('../index.mjs');
  phase = 'fixture';
  try {
    await withFixture(engine, initialize, file =>
      withDirect(engine, file, async read => {
        phase = 'manifest';
        const source = await nativeSource(read, engine.api.version());
        evidence.before = manifest(engine, source);
        assert.deepEqual(evidence.before.files, initial.files);
        phase = 'native-engine';
        evidence.pinned_engine = isPinnedEngine(evidence.before.versions.native);
        if ([soakMode(releaseHours), soakMode(extendedHours)].includes(evidence.mode)) {
          requireDurationTarget(evidence.machine, evidence.before.versions.native);
        }
        await soak(engine, file, read, progress);
      }));
  } finally {
    if (evidence.before) {
      evidence.after = manifest(engine, evidence.before.versions.native.source_id);
      evidence.unchanged = evidence.before.sha256 === evidence.after.sha256;
    }
  }
  phase = 'manifest';
  assert.ok(evidence.unchanged && !interrupted);
  evidence.verified = true;
  evidence.completed_4h = evidence.mode === soakMode(releaseHours);
  evidence.completed_24h = evidence.mode === soakMode(extendedHours);
}

try {
  await run();
} catch {
  evidence.failure = interrupted ? 'interrupted' : phase;
  if (phase === 'arguments') evidence.usage = 'node bench/soak.mjs (--seconds 1..3600 | --hours 1..24) [--progress]';
  process.exitCode = 1;
}
console.log(JSON.stringify(evidence));
