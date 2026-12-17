// Licensed under the Apache License, Version 2.0.

// M0 fixed SQL baselines. The only SDK operation shared with the reference
// rollup is the release's snapshot validation, so the same rule is timed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { cpus, release, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { baselinePlans, dailyRollup, expectedRows, fixtureId, model, period, scales, seed } from './acceleration-fixture.mjs';
import { withFixture } from '../test/support/duckdb.mjs';

const releasePin = { tag: 'v2.5.0', commit: '55d87e4214205b9e5c98d4f27b237ff9397dc2ea', sdk: '1.1.0-rc.1',
  lock_sha256: '2ca6386b80b229d07866f58d676752138cf2d5c11b6ff4adacd92f1c50f13715',
  validator_sha256: 'd01a67d10b40701bb55829fb8f3abc7d197790bb0528d55fd2411999e8a12914' };
const settings = { threads: '2', memory_limit: '4GiB', temp_directory: '', max_temp_directory_size: '0B',
  enable_external_access: 'false', autoload_known_extensions: 'false', autoinstall_known_extensions: 'false',
  lock_configuration: 'true' };
const observedSettings = { ...settings, memory_limit: '4.0 GiB', max_temp_directory_size: '0 bytes' };
const rollupRowsSQL = `SELECT region, day::VARCHAR AS day, orders::VARCHAR AS orders, sales::VARCHAR AS sales
  FROM reference_daily ORDER BY region COLLATE "binary", day`;
const digest = data => createHash('sha256').update(data).digest('hex');
const fileDigest = paths => digest(paths.map(path => readFileSync(new URL(path, import.meta.url))).join('\0'));
const milliseconds = value => Number(value.toFixed(6));

function releaseBlob(path) {
  return execFileSync('git', ['--no-replace-objects', 'cat-file', 'blob',
    `${releasePin.commit}:products/akidb-a/${path}`], { cwd: new URL('..', import.meta.url), timeout: 5_000 });
}

async function releaseValidator() {
  const names = ['catalog-query.mjs', 'catalog.mjs', 'contract.mjs', 'metrics.mjs'];
  const sources = names.map(name => releaseBlob(`src/${name}`));
  const sha256 = digest(sources.join('\0'));
  assert.equal(sha256, releasePin.validator_sha256, 'Unexpected AkiDB v2.5.0 snapshot validator');
  const scratch = await mkdtemp(join(tmpdir(), 'akidb-a-baseline-'));
  try {
    for (const [index, name] of names.entries()) {
      await writeFile(join(scratch, name), sources[index], { flag: 'wx' });
    }
    const { integrityQuery, validateIntegrity } = await import(pathToFileURL(join(scratch, 'catalog-query.mjs')).href);
    const integrity = integrityQuery(model, { workspace: 'cedar', constraints: [], relationships: [] });
    return { sha256, integrity, validateIntegrity };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function read(connection, sql, bindings = []) {
  const result = await connection.run(sql, bindings);
  try { return await result.getRowObjects(); } finally { result.closeSync(); }
}

async function withDatabase(engine, file, access_mode, work) {
  const database = await engine.api.DuckDBInstance.create(file, { ...settings, access_mode });
  try { return await work(database); } finally { database.closeSync(); }
}

async function withConnections(database, count, work) {
  const connections = [];
  try {
    for (let i = 0; i < count; i++) connections.push(await database.connect());
    return await work(connections);
  } finally {
    for (const connection of connections) connection.closeSync();
  }
}

async function timed(fn) {
  const start = performance.now();
  const value = await fn();
  return { value, ms: milliseconds(performance.now() - start) };
}

async function build(engine, file, dailyExpected, { integrity, validateIntegrity }) {
  return withDatabase(engine, file, 'READ_WRITE', database => withConnections(database, 1, async ([connection]) => {
    await read(connection, 'CHECKPOINT');
    const bytesBefore = (await stat(file)).size;
    const start = performance.now();
    await read(connection, 'BEGIN');
    let validation;
    let materialization;
    try {
      validation = await timed(async () => {
        const rows = await read(connection, integrity.sql, integrity.bindings);
        assert.equal(rows.length, 1);
        validateIntegrity(rows[0]);
      });
      materialization = await timed(() => read(connection, dailyRollup));
      await read(connection, 'COMMIT');
    } catch (error) {
      await read(connection, 'ROLLBACK');
      throw error;
    }
    const build_ms = milliseconds(performance.now() - start);
    const checkpoint = await timed(() => read(connection, 'CHECKPOINT'));
    const bytesAfter = (await stat(file)).size;
    assert.deepEqual(await read(connection, rollupRowsSQL), dailyExpected);
    return {
      validation_ms: validation.ms, materialization_ms: materialization.ms, build_ms,
      checkpoint_ms: checkpoint.ms, database_bytes_before: bytesBefore, database_bytes_after: bytesAfter,
      storage_bytes_delta: bytesAfter - bytesBefore, rollup_rows: dailyExpected.length,
      validation_queries: 1, materialization_queries: 1,
    };
  }));
}

function planResults(expected) {
  return Object.fromEntries(Object.entries(baselinePlans).map(([name, plan]) => {
    const { sql, rollupSQL = sql, metrics, group_by, columns, filters = [], period: when = period } = plan;
    assert.ok(expected[name].length > 0, name + ' unexpectedly has no oracle rows');
    return [name, {
      question: { metrics, group_by, columns, filters, period: when },
      task_sha256: digest(JSON.stringify([name, metrics, group_by, columns, filters, when, sql, rollupSQL])),
      expected_sha256: digest(JSON.stringify(expected[name])), expected_rows: expected[name].length,
      b0: { route: 'facts', cold_ms: [], connect_ms: [], hot_ms: [], query_count: 0 },
      b1: { route: plan.rollupSQL ? 'rollup' : 'facts', cold_ms: [], connect_ms: [], hot_ms: [], query_count: 0 },
    }];
  }));
}

async function measure(database, result, expected, clients, waves, repeat) {
  await withConnections(database, 1, async ([connection]) => {
    const names = ['access_mode', ...Object.keys(settings)];
    const [actual] = await read(connection, 'SELECT ' + names.map(key =>
      `current_setting('${key}')::VARCHAR AS ${key}`).join(', '));
    assert.deepEqual(actual, { access_mode: 'read_only', ...observedSettings });
  });
  for (const [index, [name, plan]] of Object.entries(baselinePlans).entries()) {
    const oracle = JSON.stringify(expected[name]);
    const sql = { b0: plan.sql, b1: plan.rollupSQL ?? plan.sql };
    const record = result.plans[name];
    const order = offset => (repeat + index + offset) % 2 ? ['b1', 'b0'] : ['b0', 'b1'];
    async function shot(connection, variant) {
      const receipt = await timed(async () => JSON.stringify(await read(connection, sql[variant])));
      assert.equal(receipt.value, oracle, name + ' ' + variant);
      record[variant].query_count++;
      return receipt.ms;
    }
    // This is the first query on each fresh connection. The file is
    // already built and warmed by setup, so this is not a disk-cold test.
    for (const variant of order(0)) {
      const { value: connection, ms } = await timed(() => database.connect());
      try {
        record[variant].connect_ms.push(ms);
        record[variant].cold_ms.push(await shot(connection, variant));
      } finally {
        connection.closeSync();
      }
    }
    await withConnections(database, clients, async connections => {
      async function wave(variant, target) {
        // Drain every worker before closing connections even if a query fails.
        const work = await Promise.allSettled(connections.map(connection => shot(connection, variant)));
        for (const item of work) {
          if (item.status === 'rejected') throw item.reason;
          target?.push(item.value);
        }
      }
      for (const variant of order(0)) await wave(variant);
      for (let waveIndex = 0; waveIndex < waves; waveIndex++) {
        for (const variant of order(waveIndex + 1)) await wave(variant, record[variant].hot_ms);
      }
    });
  }
  return withConnections(database, 1, async ([connection]) => {
    const [{ bytes }] = await read(connection, 'SELECT coalesce(sum(size), 0)::BIGINT AS bytes FROM duckdb_temporary_files()');
    assert.equal(bytes, 0n);
    return Number(bytes);
  });
}

function summarize(result, full) {
  for (const task of Object.values(result.plans)) {
    for (const run of [task.b0, task.b1]) {
      const sorted = run.hot_ms.toSorted((a, b) => a - b);
      const rank = q => sorted[Math.ceil(q * sorted.length) - 1];
      run.hot = { n: sorted.length };
      if (full) Object.assign(run.hot, { p50: rank(0.50), p95: rank(0.95), p99: rank(0.99), max: sorted.at(-1) });
    }
  }
}

/** Execute B0 and B1 without loading an LLM or a candidate planner. */
export async function runSQLBaseline(engine, { full, rows: selected, clients: clientOption = '1' }) {
  const clients = Number(clientOption);
  assert.ok(['1', '4', '8', '16'].includes(clientOption), '--clients must be 1, 4, 8, or 16');
  const counts = selected === undefined ? full ? scales : [scales[0]] : [Number(selected)];
  assert.ok(counts.every(rows => scales.includes(rows)) &&
    (selected === undefined || selected === String(counts[0])), '--rows must be 100000, 1000000, 5000000, or 10000000');
  const lock = readFileSync(new URL('../package-lock.json', import.meta.url));
  const package_lock_sha256 = digest(lock);
  const releaseLock = releaseBlob('package-lock.json');
  assert.equal(digest(releaseLock), releasePin.lock_sha256, 'Unexpected AkiDB v2.5.0 dependency lock');
  const pinned = JSON.parse(releaseLock).packages;
  const installed = JSON.parse(lock).packages;
  // Compare the native runtime closure, including platform bindings and libc detection.
  // Optional transports elsewhere in the current lock do not participate in these queries.
  for (const path of Object.keys(pinned)) {
    if (path.startsWith('node_modules/@duckdb/') || path === 'node_modules/detect-libc') {
      assert.deepEqual(installed[path], pinned[path], 'DuckDB release dependency changed: ' + path);
    }
  }
  const locked = pinned['node_modules/@duckdb/node-api'].version;
  assert.equal(engine.versions.node_api, locked, 'Install the DuckDB version in the release lock');
  const validator = await releaseValidator();
  const { integrity, sha256: validator_sha256 } = validator;
  const repetitions = full ? 5 : 1;
  const waves = full ? Math.ceil(20 / clients) : 2;
  const report = {
    workload: 'akidb-a-sql-baseline-v1', release: releasePin, mode: full ? 'full' : 'smoke',
    started: new Date().toISOString(), verified: false, failures: 0,
    fixture: { id: fixtureId, sha256: fileDigest(['./acceleration-fixture.mjs']) },
    machine: { platform: process.platform, arch: process.arch, kernel: release(),
      cpu: cpus()[0].model, cpu_count: cpus().length, memory_bytes: totalmem() },
    versions: { node: process.version, ...engine.versions,
      locked_node_api: locked, package_lock_sha256, validator_sha256,
      harness_sha256: fileDigest(['./sql-baseline.mjs', './acceleration.mjs', './acceleration-fixture.mjs',
        '../test/support/duckdb.mjs']) },
    settings, concurrency: clients, repetitions, warmup_waves: 1, measured_waves_per_repetition: waves,
    result_cache: 'disabled', read_access: 'READ_ONLY',
    cold_definition: 'first query on a fresh connection after fixture and rollup build, with OS pages potentially warm',
    maintenance_strategy: 'full rebuild on the same immutable snapshot',
    validation_query_sha256: digest(JSON.stringify([integrity.sql, integrity.bindings])),
    build_query_sha256: digest(dailyRollup), results: [],
  };
  try {
    for (const rows of counts) {
      const fixtureSQL = seed(rows);
      const expected = expectedRows(rows);
      const result = { rows, fixture_sha256: digest(fixtureSQL), builds: [], spills: [], plans: planResults(expected) };
      report.results.push(result);
      for (let repeat = 0; repeat < repetitions; repeat++) {
        let generation;
        await withFixture(engine, async connection => {
          generation = await timed(() => read(connection, fixtureSQL));
        }, async file => {
          const b1 = await build(engine, file, expected.daily, validator);
          const record = { repetition: repeat + 1, generation_ms: generation.ms, b1 };
          result.builds.push(record);
          const bytes = await withDatabase(engine, file, 'READ_ONLY', database =>
            measure(database, result, expected, clients, waves, repeat));
          result.spills.push(bytes);
          record.maintenance = await build(engine, file, expected.daily, validator);
        });
        process.stderr.write(`${rows} rows, ${clients} client(s), B0/B1 repetition ${repeat + 1}/${repetitions} verified\n`);
      }
      summarize(result, full);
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
}
