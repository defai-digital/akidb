// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { parseArgs } from 'node:util';
import { analyze, createAnalyticsRuntime, registerDataset } from '../index.mjs';
import { limits } from '../src/local.mjs';
import { loadEngine, withFixture } from '../test/support/duckdb.mjs';

const { values: { full } } = parseArgs({ options: { full: { type: 'boolean' } } });
const engine = loadEngine();
const repetitions = full ? 5 : 1;
const measurements = full ? 20 : 2;
const inputSizes = full ? [1_000_000, 5_000_000] : [100_000];
const options = { ...limits, access_mode: 'READ_ONLY', memory_limit: '1GiB' };
const digest = data => createHash('sha256').update(data).digest('hex');
const milliseconds = n => Number(n.toFixed(6));
const sourceDigest = paths => digest(paths.map(path => readFileSync(new URL(path, import.meta.url), 'utf8')).join('\0'));

const model = registerDataset({
  dataset: 'orders', version: 1, grain: ['workspace_id', 'id'],
  columns: {
    workspace_id: { type: 'VARCHAR', nullable: false },
    id: { type: 'BIGINT', nullable: false },
    day: { type: 'DATE', nullable: false },
    channel: { type: 'VARCHAR', nullable: false },
    amount: { type: 'DECIMAL(15,2)', nullable: false },
  },
  dimensions: { channel: { column: 'channel', version: 1 }, day: { column: 'day', version: 1 } },
  metrics: {
    revenue: { aggregation: 'sum', column: 'amount', version: 1, unit: 'USD' },
    orders: { aggregation: 'count', version: 1, unit: 'orders' },
  },
});
const budget = { timeout_ms: 10_000, max_rows: 100 };
const filters = [
  { date: '2026-02-01', offset: 31 },
  { date: '2026-04-01', offset: 90 },
];
const requests = filters.map(({ date }) => ({
  dataset: model.dataset, version: model.version, mode: 'exact',
  group_by: ['channel'], metrics: ['revenue', 'orders'], budget,
  filters: [{ dimension: 'day', op: 'gte', value: date }],
}));
const workspace = 'alpha';
const nativeSQL = `SELECT channel, sum(amount)::VARCHAR AS revenue, count(*)::VARCHAR AS orders
  FROM main.orders WHERE workspace_id COLLATE "binary" = ?::VARCHAR AND day >= ?::DATE
  GROUP BY channel ORDER BY channel COLLATE "binary" ASC NULLS LAST`;
const trialOrders = [
  ['validate', 'reuse', 'native'], ['validate', 'native', 'reuse'],
  ['reuse', 'validate', 'native'], ['reuse', 'native', 'validate'],
  ['native', 'validate', 'reuse'], ['native', 'reuse', 'validate'],
];
const variants = trialOrders[0];
const grainCheck = /HAVING count\(\*\) > 1/;
const encode = rows => Buffer.from(JSON.stringify(rows), 'utf8');
const queryHash = ({ sql, bindings }) => digest(JSON.stringify([sql, bindings.map(b => [typeof b, String(b)])]));
const report = {
  workload: 'catalog-snapshot-checks-v1', mode: full ? 'full' : 'smoke',
  started: new Date().toISOString(), verified: false, failures: 0,
  machine: { platform: process.platform, arch: process.arch, kernel: release(),
    cpu: cpus()[0].model, cpu_count: cpus().length, memory_bytes: totalmem() },
  versions: {
    node: process.version, ...engine.versions,
    sdk_sha256: sourceDigest([
      '../index.mjs', ...['analysis', 'catalog', 'catalog-query', 'contract', 'execution', 'runtime']
        .map(name => `../src/${name}.mjs`),
    ]),
    harness_sha256: sourceDigest(['./snapshot-checks.mjs', '../src/local.mjs', '../test/support/duckdb.mjs']),
  },
  limits: options, concurrency: 1, result_cache: 'disabled', connection: 'warm',
  encoding: 'UTF-8 JSON rows', repetitions, measured_triplets_per_repetition: measurements,
  requests, results: [],
};

function seedSQL(size) {
  return `CREATE TABLE orders AS
    SELECT CASE WHEN i % 10 = 0 THEN 'other' ELSE 'alpha' END AS workspace_id,
      i AS id, DATE '2026-01-01' + (i % 180)::INTEGER AS day,
      'c' || lpad((i % 47)::VARCHAR, 2, '0') AS channel,
      ((i % 2489) * 0.01)::DECIMAL(15,2) AS amount
    FROM range(${size}) AS fixture(i)`;
}

// Compute each group in integer cents independently of DuckDB and the SDK.
function expectedRows(size, offset) {
  const counts = Array(47).fill(0);
  const cents = Array(47).fill(0n);
  for (let i = 0; i < size; i++) {
    if (i % 10 === 0 || i % 180 < offset) continue;
    const group = i % 47;
    counts[group]++;
    cents[group] += BigInt(i % 2489);
  }
  const rows = [];
  for (const [group, count] of counts.entries()) {
    if (count === 0) continue;
    const digits = String(cents[group]).padStart(3, '0');
    rows.push({ channel: 'c' + String(group).padStart(2, '0'),
      revenue: digits.slice(0, -2) + '.' + digits.slice(-2), orders: String(count) });
  }
  return encode(rows);
}

async function withBenchmarkConnection(path, run) {
  const database = await engine.api.DuckDBInstance.create(path, options);
  try {
    const connection = await database.connect();
    try {
      return await run(async (sql, bindings, signal) => {
        signal?.throwIfAborted();
        const interrupt = () => connection.interrupt();
        signal?.addEventListener('abort', interrupt, { once: true });
        try {
          const result = await connection.run(sql, bindings);
          try {
            const rows = await result.getRowObjects();
            signal?.throwIfAborted();
            return rows;
          } finally {
            result.closeSync();
          }
        } finally {
          signal?.removeEventListener('abort', interrupt);
        }
      });
    } finally {
      connection.closeSync();
    }
  } finally {
    database.closeSync();
  }
}

async function trial(read, input, expected, repeat) {
  const settings = Object.keys(options).map(key => `current_setting('${key}')::VARCHAR AS ${key}`);
  const [actual] = await read(`SELECT ${settings.join(', ')}, 9007199254740993::BIGINT AS probe`, []);
  assert.equal(actual.probe, 9007199254740993n);
  delete actual.probe;
  assert.deepEqual(actual, { ...options, memory_limit: '1.0 GiB', max_temp_directory_size: '0 bytes',
    access_mode: 'read_only' });
  report.observed_limits ??= actual;

  const samples = Object.fromEntries(variants.map(name => [name, []]));
  const trace = [];
  const authorizations = { validate: 0, reuse: 0 };
  async function tracedRead(sql, bindings, signal) {
    trace.push({ sql, bindings });
    return read(sql, bindings, signal);
  }
  const grant = {
    dataset: model, snapshot: {
      id: `orders-${input}-${repeat}`, observed_at: '2026-12-16T00:00:00Z', complete: true,
    },
    workspace_id: workspace, read: tracedRead,
    metrics: requests[0].metrics, dimensions: Object.keys(model.dimensions), profiles: [],
    budget: { ...budget, max_bytes: 65_536 },
  };
  const reuse = { principal_id: 'bench', policy_version: '1',
    source_version: 'orders-v1', data_revision: grant.snapshot.id };
  const runtime = createAnalyticsRuntime({ cache_bytes: 0 });
  const referenceRuntime = createAnalyticsRuntime({ cache_bytes: 0 });
  const hosts = {
    validate: referenceRuntime.host({ authorize() { authorizations.validate++; return grant; } }),
    reuse: runtime.host({ authorize() { authorizations.reuse++; return { ...grant, reuse }; } }),
  };
  const bindingHashes = {};

  async function shot(variant, requestIndex, { validate, warmup = false } = {}) {
    trace.length = 0;
    const { date } = filters[requestIndex];
    const isNative = variant === 'native';
    const start = performance.now();
    const response = isNative
      ? { rows: await tracedRead(nativeSQL, [workspace, date], AbortSignal.timeout(budget.timeout_ms)) }
      : await analyze(model, requests[requestIndex], hosts[variant]);
    const bytes = encode(response.rows);
    const elapsed = milliseconds(performance.now() - start);

    assert.deepEqual(bytes, expected[requestIndex]);
    assert.equal(trace.length, 1);
    const [{ sql, bindings }] = trace;
    assert.deepEqual(bindings, isNative ? [workspace, date] : [workspace, date, 101n]);
    if (!isNative) {
      assert.equal(response.cache, 'disabled');
      assert.equal(response.source.snapshot_id, grant.snapshot.id);
      assert.equal(response.exact, true);
      assert.equal(grainCheck.test(sql), validate ?? (variant === 'validate'));
    }
    if (!warmup) samples[variant].push(elapsed);
    const queryKind = variant === 'reuse' && validate === true ? 'validate' : variant;
    const key = `${queryKind}-${requestIndex}`;
    const hash = queryHash(trace[0]);
    if (bindingHashes[key]) assert.equal(hash, bindingHashes[key]);
    else bindingHashes[key] = hash;
    return elapsed;
  }

  try {
    for (const requestIndex of filters.keys()) {
      await shot('native', requestIndex, { warmup: true });
      await shot('validate', requestIndex, { warmup: true });
    }
    const first_check_ms = await shot('reuse', 0, { validate: true, warmup: true });
    assert.equal(runtime.health().snapshot_checks, 1);
    assert.equal(runtime.health().snapshot_checks_reused, 0);
    const first_reuse_ms = await shot('reuse', 1, { warmup: true });
    assert.equal(runtime.health().snapshot_checks, 1);
    assert.equal(runtime.health().snapshot_checks_reused, 1);
    const trialOrder = [];
    for (let i = 0; i < measurements; i++) {
      const variantOrder = trialOrders[(i + repeat) % trialOrders.length];
      trialOrder.push(variantOrder);
      for (const variant of variantOrder) await shot(variant, i % filters.length);
    }
    assert.deepEqual(authorizations, {
      validate: measurements + filters.length, reuse: measurements + filters.length,
    });
    const health = runtime.health();
    assert.equal(health.snapshot_checks, 1);
    assert.equal(health.snapshot_checks_reused, measurements + 1);
    assert.equal(health.snapshot_check_entries, 1);
    assert.equal(health.cache_entries, 0);
    const [spill] = await read('SELECT coalesce(sum(size), 0)::BIGINT AS bytes FROM duckdb_temporary_files()', []);
    assert.equal(spill.bytes, 0n);
    return { repetition: repeat + 1, trial_order: trialOrder, first_check_ms, first_reuse_ms,
      samples_ms: samples, query_hashes: bindingHashes, runtime: health, spill_after_bytes: Number(spill.bytes) };
  } finally {
    await Promise.all([runtime.close(), referenceRuntime.close()]);
  }
}

function summarize(series) {
  const samples = Object.fromEntries(variants.map(name => [
    name, series.trials.flatMap(trial => trial.samples_ms[name]),
  ]));
  series.measured_triplets = samples.validate.length;
  series.reuse_slower_pairs = samples.reuse.filter((n, i) => n > samples.validate[i]).length;
  if (!full) return;
  series.percentiles_ms = Object.fromEntries(variants.map(name => {
    const sorted = samples[name].toSorted((a, b) => a - b);
    const nearestRank = quantile => sorted[Math.ceil(sorted.length * quantile) - 1];
    return [name, { p50: nearestRank(0.5), p95: nearestRank(0.95) }];
  }));
  series.p95_reduction = 1 - series.percentiles_ms.reuse.p95 / series.percentiles_ms.validate.p95;
  series.within_target = series.p95_reduction >= 0.60;
}

try {
  for (const size of inputSizes) {
    const seed = seedSQL(size);
    const expected = filters.map(({ offset }) => expectedRows(size, offset));
    const series = { input_rows: size, seed_sha256: digest(seed),
      result_sha256: expected.map(digest), trials: [] };
    report.results.push(series);
    for (let repeat = 0; repeat < repetitions; repeat++) {
      const result = await withFixture(engine, seed, path =>
        withBenchmarkConnection(path, read => trial(read, size, expected, repeat)));
      series.trials.push(result);
      process.stderr.write(`${size} rows, repetition ${repeat + 1}/${repetitions} verified\n`);
    }
    summarize(series);
  }
  report.verified = true;
} catch (error) {
  report.failures++;
  throw error;
} finally {
  report.finished = new Date().toISOString();
  report.process_peak_rss_kib = process.resourceUsage().maxRSS;
  console.log(JSON.stringify(report));
}
