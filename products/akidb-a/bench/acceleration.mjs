// Licensed under the Apache License, Version 2.0.

// Reused snapshot checks and rollups against validated facts and plain SQL.
// See docs/quality/akidb-a-acceleration.md.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { cpus, release, totalmem } from 'node:os';
import { parseArgs } from 'node:util';
import { analyze, buildRollup, createAnalyticsRuntime } from '../index.mjs';
import { model, period, plans, seed } from './acceleration-fixture.mjs';
import { runSQLBaseline } from './sql-baseline.mjs';
import { loadEngine, withFixture } from '../test/support/duckdb.mjs';

const { values } = parseArgs({ options: {
  full: { type: 'boolean' }, baseline: { type: 'boolean' }, rows: { type: 'string' }, clients: { type: 'string' },
} });
const repetitions = values.full ? 5 : 1;
const samples = values.full ? 20 : 2;
const sizes = values.full ? [1_000_000, 5_000_000] : [100_000];
const settings = { threads: '2', memory_limit: '4GiB', max_temp_directory_size: '0B' };
const engine = loadEngine();
const digest = paths => createHash('sha256').update(paths.map(path =>
  readFileSync(new URL(path, import.meta.url), 'utf8')).join('\0')).digest('hex');
const round = n => Number(n.toFixed(3));

const report = {
  workload: 'acceleration-v1', mode: values.full ? 'full' : 'smoke', started: new Date().toISOString(), verified: false,
  machine: { platform: process.platform, arch: process.arch, kernel: release(), cpu: cpus()[0].model,
    cpu_count: cpus().length, memory_bytes: totalmem() },
  versions: { node: process.version, ...engine.versions,
    sdk_sha256: digest(['analysis', 'catalog', 'catalog-query', 'contract', 'execution', 'metrics', 'rollup', 'runtime']
      .map(name => `../src/${name}.mjs`)), harness_sha256: digest(['./acceleration.mjs', './acceleration-fixture.mjs']) },
  settings, concurrency: 1, result_cache: 'disabled', connection: 'warm', repetitions,
  samples_per_repetition: samples, results: [],
};

async function measure(file, rows, result, repeat) {
  const database = await engine.api.DuckDBInstance.create(file, settings);
  const connection = await database.connect();
  const read = async (sql, bindings = []) => {
    const response = await connection.run(sql, bindings);
    try { return await response.getRowObjects(); } finally { response.closeSync(); }
  };
  const grant = {
    dataset: model, workspace_id: 'cedar', metrics: Object.keys(model.metrics), dimensions: Object.keys(model.dimensions),
    snapshot: { id: 'bench', observed_at: '2026-01-01T00:00:00Z', complete: true,
      coverage: { start: period.start, end_exclusive: period.end_exclusive } },
    budget: { max_rows: 10_000, max_bytes: 1 << 24, timeout_ms: 60_000 }, read,
    reuse: { principal_id: 'p', policy_version: '1', source_version: '1', data_revision: '1' },
  };
  const host = overrides => ({ authorize: () => ({ ...grant, ...overrides }) });
  try {
    await read('CHECKPOINT');
    const before = (await stat(file)).size;
    const start = performance.now();
    const receipt = await buildRollup(model, { rollup: 'daily', budget: { max_rows: 10_000, timeout_ms: 60_000 } }, host({
      async transaction(work) {
        await read('BEGIN');
        try {
          const value = await work(read);
          await read('COMMIT');
          return value;
        } catch (error) {
          await read('ROLLBACK');
          throw error;
        }
      },
    }));
    const build_ms = round(performance.now() - start);
    await read('CHECKPOINT');
    result.builds.push({ build_ms, rollup_rows: receipt.rows, stored_bytes: (await stat(file)).size - before });

    const runtime = createAnalyticsRuntime();
    const hosts = { validated: host(), reused: runtime.host(host()), rollup: runtime.host(host({ rollups: [receipt] })) };
    for (const [name, { sql, ...plan }] of Object.entries(plans)) {
      const request = { dataset: 'orders', version: 1, mode: 'exact', period, budget: { max_rows: 10_000, timeout_ms: 60_000 },
        ...plan };
      const variants = { plain: async () => ({ rows: await read(sql) }) };
      for (const [variant, owner] of Object.entries(hosts)) variants[variant] = () => analyze(model, request, owner);
      const series = result.plans[name] ??= Object.fromEntries(Object.keys(variants).map(key => [key, []]));
      const order = Object.keys(variants);
      let expected;
      for (let sample = 0; sample <= samples; sample++) {
        order.push(order.shift());
        for (const variant of order) {
          const begin = performance.now();
          const { rows: actual, acceleration } = await variants[variant]();
          const elapsed = performance.now() - begin;
          const encoded = JSON.stringify(actual);
          expected ??= encoded;
          assert.equal(encoded, expected, `${name} ${variant}`);
          if (variant === 'rollup') {
            assert.equal(acceleration.rollup, name === 'distinct_accounts' ? null : 'daily');
            result.rollup_hits += acceleration.rollup !== null;
            result.rollup_requests++;
          }
          if (sample) series[variant].push(round(elapsed));
        }
      }
    }
    const { checks, checks_reused } = runtime.health();
    assert.equal(checks, 1);
    result.checks_reused = (result.checks_reused ?? 0) + checks_reused;
  } finally {
    connection.closeSync();
    database.closeSync();
  }
  process.stderr.write(`${rows} rows, repetition ${repeat + 1}/${repetitions} verified\n`);
}

function summarize(result) {
  for (const series of Object.values(result.plans)) {
    for (const [variant, values] of Object.entries(series)) {
      const sorted = values.toSorted((a, b) => a - b);
      const rank = fraction => sorted[Math.ceil(fraction * sorted.length) - 1];
      series[variant] = { n: values.length, p50: rank(0.5), p95: rank(0.95), max: sorted.at(-1) };
    }
    series.reused_p95_reduction = round(1 - series.reused.p95 / series.validated.p95);
    series.rollup_p95_of_reused = round(series.rollup.p95 / series.reused.p95);
  }
}

if (values.baseline) {
  await runSQLBaseline(engine, values);
} else {
  assert.ok(values.rows === undefined && values.clients === undefined, '--rows and --clients require --baseline');
  try {
    for (const rows of sizes) {
      const result = { rows, builds: [], rollup_hits: 0, rollup_requests: 0, plans: {} };
      report.results.push(result);
      for (let repeat = 0; repeat < repetitions; repeat++) {
        await withFixture(engine, seed(rows), file => measure(file, rows, result, repeat));
      }
      summarize(result);
    }
    report.verified = true;
  } finally {
    report.finished = new Date().toISOString();
    report.process_peak_rss_kib = process.resourceUsage().maxRSS;
    console.log(JSON.stringify(report));
  }
}
