// Licensed under the Apache License, Version 2.0.

// Closed-loop load over the SDK's uncached, authorized run metrics.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { analyzeRuns, createAnalyticsRuntime } from '../index.mjs';
import { limits, loadEngine, withDirect, withFixture, withOwner } from '../test/support/duckdb.mjs';
import { host, request, snapshot, table } from '../test/support/runs.mjs';

const { values } = parseArgs({ options: { 'ax-bi': { type: 'boolean' }, trial: { type: 'string' } } });
const axBi = !!values['ax-bi'];
const levels = [1, 4, 8, 16];
const repetitions = 5;
const requests = 208; // Equal work for every client count, 1,040 observations per series.
const capacity = { max_concurrent: axBi ? 3 : 1, max_queued: axBi ? 13 : 15, cache_bytes: 0 };
const plan = { ...request, rollup: true };
const seed = table + `INSERT INTO agent_runs
  SELECT 'cedar', i, 1, 'ops', IF(i % 10 < 8, 'A', 'B'), '2026-11-02',
         IF(i % 5 = 0, 'failed', 'succeeded')
  FROM range(100000) AS r(i)`;
const expected = [
  { model_id: 'A', grouping_id: '0', run_count: '80000', success_rate: '0.75000000' },
  { model_id: 'B', grouping_id: '0', run_count: '20000', success_rate: '1.00000000' },
  { model_id: null, grouping_id: '1', run_count: '100000', success_rate: '0.80000000' },
];
const digest = value => createHash('sha256').update(value).digest('hex');
const round = value => Number(value.toFixed(4));
const settings = Object.keys(limits).map(k => `current_setting('${k}')::VARCHAR AS ${k}`);

async function spillBytes(read) {
  const [row] = await read('SELECT coalesce(sum(size), 0)::BIGINT AS bytes FROM duckdb_temporary_files()', []);
  return Number(row.bytes);
}

async function trial(clients) {
  assert.ok(levels.includes(clients));
  const engine = loadEngine(axBi);
  const connect = axBi ? withOwner : withDirect;
  const metadata = { versions: { node: process.version, ...engine.versions } };
  if (axBi) {
    const owner = resolve(process.env.AX_BI_ROOT, 'ax-bi-services/dist/native/localDuckDbOwner.js');
    metadata.versions.owner_sha256 = digest(readFileSync(owner));
  }
  metadata.versions.sdk_sha256 = digest(['contract', 'execution', 'runs', 'run-query', 'runtime']
    .map(name => readFileSync(new URL(`../src/${name}.mjs`, import.meta.url), 'utf8')).join('\0'));
  metadata.versions.local_host_sha256 = digest(readFileSync(new URL('../src/local.mjs', import.meta.url)));
  metadata.versions.driver_sha256 = digest(readFileSync(new URL(import.meta.url)));
  return withFixture(engine, seed, file => connect(engine, file, async read => {
    const [actual] = await read(`SELECT ${settings.join(', ')}`, []);
    assert.deepEqual({ ...actual }, {
      ...limits, memory_limit: '128.0 MiB', max_temp_directory_size: '0 bytes',
    });
    metadata.observed_limits = actual;
    const warm = createAnalyticsRuntime(capacity);
    const warmed = warm.host(host(async (sql, args, signal) => {
      metadata.query_sha256 ??= digest(JSON.stringify([sql, args.map(v => [typeof v, String(v)])]));
      return read(sql, args, signal);
    }));
    await Promise.all(Array.from({ length: clients }, async () => {
      assert.deepEqual((await analyzeRuns(plan, warmed)).rows, expected);
    }));
    await warm.close();

    const runtime = createAnalyticsRuntime(capacity);
    const result = {
      clients, latency_ms: [], queue_ms: [], failures: 0, cancellations: 0, error_counts: {},
      spill_before_bytes: await spillBytes(read),
    };
    const owner = host(read);
    let previousWait = 0;
    async function client() {
      // Each client submits one request at a time. Authorization starts
      // synchronously on admission, immediately after the queue counter moves.
      const managed = runtime.host({
        authorize() {
          const current = runtime.health().queue_wait_ms;
          result.queue_ms.push(round(current - previousWait));
          previousWait = current;
          return owner.authorize();
        },
      });
      for (let i = 0; i < requests / clients; i++) {
        const start = performance.now();
        try {
          const response = await analyzeRuns(plan, managed);
          const elapsed = performance.now() - start;
          assert.equal(response.cache, 'disabled');
          assert.deepEqual(response.rows, expected);
          result.latency_ms.push(round(elapsed));
        } catch (error) {
          const code = error.code ?? 'UNEXPECTED';
          result.error_counts[code] = (result.error_counts[code] ?? 0) + 1;
          if (code === 'CANCELLED') result.cancellations++;
          else result.failures++;
        }
      }
    }
    const start = performance.now();
    await Promise.all(Array.from({ length: clients }, client));
    await runtime.close();
    result.elapsed_ms = round(performance.now() - start);
    result.health = runtime.health();
    result.spill_after_bytes = await spillBytes(read);
    result.peak_rss_kib = process.resourceUsage().maxRSS;
    const sampledWait = result.queue_ms.reduce((sum, delay) => sum + delay, 0);
    result.verified = result.latency_ms.length === requests && result.queue_ms.length === requests &&
      result.health.state === 'closed' && result.health.completed === requests &&
      result.health.peak_active === Math.min(clients, capacity.max_concurrent) &&
      result.health.peak_queued === Math.max(0, clients - capacity.max_concurrent) &&
      Math.abs(sampledWait - result.health.queue_wait_ms) <= requests * 0.000051 &&
      !result.spill_before_bytes && !result.spill_after_bytes;
    return { metadata, result };
  }));
}

function percentiles(input) {
  const sorted = input.toSorted((a, b) => a - b);
  const quantile = p => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
  return { n: sorted.length, p50: quantile(0.50), p95: quantile(0.95), p99: quantile(0.99) };
}

function measure() {
  const report = {
    workload: 'run-rollup-load-v1', route: axBi ? 'AX BI chart-v1' : 'direct DuckDB',
    started: new Date().toISOString(), verified: false,
    machine: { platform: process.platform, arch: process.arch, kernel: release(),
      cpu: cpus()[0].model, memory_bytes: totalmem() },
    capacity, limits, repetitions, warmup_waves: 1, measured_requests_per_repetition: requests,
    input_rows: 100000, seed_sha256: digest(seed), plan,
    snapshot: { ...snapshot, cutoff_revision: String(snapshot.cutoff_revision) },
    results: levels.map(clients => ({ clients, trials: [] })),
  };
  try {
    for (let i = 0; i < repetitions; i++) {
      // Rotate order. Fresh processes isolate DuckDB instances and RSS peaks.
      for (let j = 0; j < levels.length; j++) {
        const series = report.results[(i + j) % levels.length];
        const args = [fileURLToPath(import.meta.url), '--trial', String(series.clients)];
        if (axBi) args.push('--ax-bi');
        const { metadata, result } = JSON.parse(execFileSync(process.execPath, args, {
          encoding: 'utf8', timeout: 120_000, killSignal: 'SIGKILL',
        }));
        report.metadata ??= metadata;
        assert.deepEqual(metadata, report.metadata, 'Engine, source, SQL or settings changed during load');
        series.trials.push(result);
        process.stderr.write(`${series.clients} clients, trial ${i + 1}/${repetitions}, verified=${result.verified}\n`);
      }
    }
    for (const series of report.results) {
      const { trials } = series;
      const sum = key => trials.reduce((total, item) => total + item[key], 0);
      series.latency_ms = percentiles(trials.flatMap(t => t.latency_ms));
      series.queue_ms = percentiles(trials.flatMap(t => t.queue_ms));
      series.peak_rss_kib = Math.max(...trials.map(t => t.peak_rss_kib));
      series.observed_spill_bytes = Math.max(...trials.flatMap(t => [t.spill_before_bytes, t.spill_after_bytes]));
      series.failures = sum('failures');
      series.cancellations = sum('cancellations');
      series.completed_per_second = round(series.latency_ms.n * 1000 / sum('elapsed_ms'));
      series.verified = trials.every(t => t.verified);
    }
    report.verified = report.results.every(s => s.verified);
    if (!report.verified) process.exitCode = 1;
  } finally {
    report.finished = new Date().toISOString();
    console.log(JSON.stringify(report));
  }
}

if (values.trial === undefined) measure();
else console.log(JSON.stringify(await trial(Number(values.trial))));
