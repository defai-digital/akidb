// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { cpus } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { adviseRollups, analyze, buildRollup, createAnalyticsRuntime } from '../index.mjs';
import { limits, loadEngine, withFixture } from '../test/support/duckdb.mjs';
import { baselinePlans, expectedRows, fixtureId, model, period, seed } from './acceleration-fixture.mjs';

const rollup = 'daily';
const settings = { ...limits, memory_limit: '4GiB', access_mode: 'READ_WRITE' };
const queryBudget = { max_rows: 10_000, timeout_ms: 60_000 };
const executions = { by_region_month: 60, sparse_region_day: 12 };
const advisoryBudget = { max_bytes: 64 * 1024 * 1024, max_build_us: 5_000_000 };
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const micros = ms => Math.round(ms * 1000);
const integerBetween = (value, lo, hi) => Number.isSafeInteger(value) && value >= lo && value <= hi;

function requestFor(name) {
  const { metrics, group_by, period: when = period, filters } = baselinePlans[name];
  return { dataset: model.dataset, version: model.version, mode: 'exact', period: when, budget: queryBudget,
    metrics, group_by, ...(filters && { filters }) };
}

function appendFacts(before, after) {
  const source = /^CREATE TABLE orders AS (.+) FROM range\(\d+\) t\(i\);$/s.exec(seed(after));
  assert.ok(source, 'The shared acceleration fixture must expose an ordered numeric range');
  return `INSERT INTO orders ${source[1]} FROM range(${before}, ${after}) t(i)`;
}

async function timed(work) {
  const start = performance.now();
  const value = await work();
  return { value, ms: performance.now() - start };
}

function percentile(samples, fraction) {
  const ordered = samples.toSorted((a, b) => a - b);
  return ordered[Math.ceil(ordered.length * fraction) - 1];
}

function distribution(samples_ms) {
  return { samples_ms, p50: percentile(samples_ms, 0.50), p95: percentile(samples_ms, 0.95) };
}

async function measure(engine, file, rows, finalRows, expectedBefore, expectedAfter, samples, repeat) {
  const database = await engine.api.DuckDBInstance.create(file, settings);
  const runtime = createAnalyticsRuntime({ cache_bytes: 0 });
  let connection;
  try {
    connection = await database.connect();
    async function read(sql, bindings = [], signal) {
      signal?.throwIfAborted();
      const interrupt = () => connection.interrupt();
      signal?.addEventListener('abort', interrupt, { once: true });
      try {
        const result = await connection.run(sql, bindings);
        try { return await result.getRowObjects(); } finally { result.closeSync(); }
      } finally {
        signal?.removeEventListener('abort', interrupt);
      }
    }
    async function transaction(work) {
      await read('BEGIN');
      try {
        const value = await work(read);
        await read('COMMIT');
        return value;
      } catch (error) {
        await read('ROLLBACK');
        throw error;
      }
    }
    function host(revision, receipts = []) {
      const grant = { dataset: model, workspace_id: 'cedar', metrics: Object.keys(model.metrics),
        dimensions: Object.keys(model.dimensions), read, transaction, rollups: receipts, budget: { ...queryBudget, max_bytes: 1 << 24 },
        snapshot: { id: `synthetic-orders-${revision}`, observed_at: `2026-01-0${revision}T00:00:00Z`, complete: true,
          coverage: { start: period.start, end_exclusive: period.end_exclusive } },
        reuse: { principal_id: 'reader', policy_version: 'v1', source_version: 'synthetic-v1', data_revision: String(revision) } };
      return runtime.host({ authorize: () => grant });
    }
    async function databaseBytes() {
      // Explicit checkpoints precede all samples. WAL bytes are recorded separately.
      const wal = await stat(`${file}.wal`).then(info => info.size, error => {
        if (error.code !== 'ENOENT') throw error;
        return 0;
      });
      assert.equal(wal, 0);
      return { file_bytes: (await stat(file)).size, wal_bytes: wal };
    }
    async function rebuild(revision, replaces, expected) {
      const before = await databaseBytes();
      const target = host(revision);
      const { value: receipt, ms: transaction_ms } = await timed(() => buildRollup(model, {
        rollup, budget: queryBudget, replaces,
      }, target));
      assert.equal(receipt.rows, expected.daily.length);
      const { ms: checkpoint_ms } = await timed(() => read('CHECKPOINT'));
      const after = await databaseBytes();
      const tables = await read("SELECT table_name FROM duckdb_tables() WHERE schema_name = 'main' ORDER BY table_name");
      const [name] = tables.filter(row => row.table_name !== model.dataset).map(row => row.table_name);
      assert.equal(tables.length, 2, 'only the facts and the current rollup should remain after publication');
      assert.match(name, /^akidb_a_[a-f0-9]{40}$/);
      const [{ bytes }] = await read(`SELECT count(DISTINCT block_id) *
        (SELECT block_size FROM pragma_database_size() WHERE database_name = current_database()) AS bytes
        FROM pragma_storage_info(?) WHERE persistent AND block_id >= 0`, [name]);
      return { receipt, name, transaction_ms, checkpoint_ms, total_ms: transaction_ms + checkpoint_ms,
        before, after, file_growth_bytes: after.file_bytes - before.file_bytes,
        referenced_data_block_bytes: Number(bytes), rollup_rows: receipt.rows };
    }
    async function query(name, owner, expected, acceleration) {
      const { value, ms } = await timed(() => analyze(model, requestFor(name), owner));
      assert.equal(value.exact, true);
      assert.deepEqual(value.rows, expected[name], `${name} disagrees with the independent integer oracle`);
      assert.deepEqual(value.acceleration, acceleration);
      return ms;
    }
    const built = { rollup, version: model.rollups[rollup].version };
    const raw = { rollup: null, reason: 'NOT_BUILT' };
    const staleRoute = { rollup: null, reason: 'STALE' };
    const ineligibleRoute = { rollup: null, reason: 'NO_MATCH' };
    await read('CHECKPOINT');
    assert.equal((await read('SELECT count(*) AS n FROM orders'))[0].n, BigInt(rows));
    const initial = await rebuild(1, [], expectedBefore);
    await query('by_region_month', host(1, [initial.receipt]), expectedBefore, built);

    // File accounting excludes ingestion. The preceding rollup is present
    // during the append and is retired inside the new build transaction.
    const { ms: append_ms } = await timed(() => read(appendFacts(rows, finalRows)));
    const { ms: append_checkpoint_ms } = await timed(() => read('CHECKPOINT'));
    assert.equal((await read('SELECT count(*) AS n FROM orders'))[0].n, BigInt(finalRows));
    const maintenance = await rebuild(2, [initial.receipt], expectedAfter);
    assert.notEqual(maintenance.name, initial.name);
    assert.notEqual(maintenance.receipt.id, initial.receipt.id);
    const fresh = host(2, [maintenance.receipt]);
    // Run fallback proofs after timing maintenance. A stale receipt forces
    // a full fact scan which would prewarm the replacement differently.
    await query('by_region_month', host(2, [initial.receipt]), expectedAfter, staleRoute);
    await query('distinct_accounts', fresh, expectedAfter, ineligibleRoute);
    const mismatched = host(2, [{ ...maintenance.receipt, version: maintenance.receipt.version + 1 }]);
    await query('by_region_month', mismatched, expectedAfter, staleRoute);

    const facts = host(2);
    const plans = {};
    for (const [index, name] of Object.keys(executions).entries()) {
      const arm = { facts: [], rollup: [] };
      for (let pair = 0; pair <= samples; pair++) {
        const order = (repeat + index + pair) % 2 ? ['rollup', 'facts'] : ['facts', 'rollup'];
        for (const variant of order) {
          const ms = await (variant === 'facts' ? query(name, facts, expectedAfter, raw) : query(name, fresh, expectedAfter, built));
          if (pair) arm[variant].push(ms);
        }
      }
      plans[name] = arm;
    }
    const { hits, cache_entries, checks_reused } = runtime.health();
    assert.equal(hits, 0);
    assert.equal(cache_entries, 0);
    assert.ok(checks_reused > 0);
    return { initial, maintenance, append_ms, append_checkpoint_ms, plans, checks_reused };
  } finally {
    await runtime.close();
    connection?.closeSync();
    database.closeSync();
  }
}

export async function runRollupWorkload({ rows = 100_000, samples = 10, repetitions = 1 } = {}) {
  assert.ok(integerBetween(rows, 1000, 5_000_000), 'rows must be an integer in 1000..5000000');
  assert.ok(integerBetween(samples, 2, 300), 'samples must be an integer in 2..300');
  assert.ok(integerBetween(repetitions, 1, 5), 'repetitions must be an integer in 1..5');
  const engine = loadEngine();
  const finalRows = rows + Math.ceil(rows / 10);
  const fixture = seed(rows);
  const expectedBefore = expectedRows(rows);
  const expectedAfter = expectedRows(finalRows);
  const trials = [];
  for (let repeat = 0; repeat < repetitions; repeat++) {
    trials.push(await withFixture(engine, fixture, file =>
      measure(engine, file, rows, finalRows, expectedBefore, expectedAfter, samples, repeat)));
  }
  const plans = Object.entries(executions).map(([id, executions]) => ({
    id, request: requestFor(id), executions, expected_sha256: digest(expectedAfter[id]), result_rows: expectedAfter[id].length,
    raw_rows: finalRows, rollup_rows: expectedAfter.daily.length,
    raw_ms: distribution(trials.flatMap(trial => trial.plans[id].facts)),
    rollup_ms: distribution(trials.flatMap(trial => trial.plans[id].rollup)),
  }));
  const builds = trials.map(({ initial, maintenance, append_ms, append_checkpoint_ms, checks_reused }) =>
    ({ initial, maintenance, append_ms, append_checkpoint_ms, checks_reused }));
  const firstSpace = builds[0].initial;
  const storageBytes = firstSpace.file_growth_bytes > 0 ? firstSpace.file_growth_bytes : firstSpace.referenced_data_block_bytes;
  const advisory_input = {
    workload: plans.map(({ id, request, executions, raw_ms, rollup_ms }) => ({
      id, request, executions, raw_us: micros(raw_ms.p50), rollup_us: { [rollup]: micros(rollup_ms.p50) },
    })),
    candidates: [{ rollup, build_us: micros(percentile(builds.map(build => build.initial.total_ms), 0.50)),
      maintenance_us: micros(percentile(builds.map(build => build.maintenance.total_ms), 0.50)), storage_bytes: storageBytes }],
    budget: advisoryBudget,
  };
  return {
    workload: 'akidb-a-rollup-workload-v1', verified: true,
    fixture: { id: fixtureId, sha256: digest([fixture, appendFacts(rows, finalRows)]), initial_fact_rows: rows,
      appended_fact_rows: finalRows - rows, final_fact_rows: finalRows },
    environment: { node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model, ...engine.versions },
    settings, repetitions, samples_per_repetition: samples,
    measurement: {
      query: 'Elapsed SDK query on a warm native DuckDB connection; matching snapshot reuse; result cache disabled; oracle checks excluded.',
      percentile: 'Nearest rank, milliseconds. Alternating fact/rollup pairs after one warmup pair per plan and repetition.',
      build: 'SDK validation and materialization transaction plus explicit CHECKPOINT. Fact append is timed separately.',
      maintenance: 'Full replacement after a checkpointed append and row count, before fallback scans. Same connection and buffer pool throughout.',
      space: 'Whole DuckDB main file length immediately after CHECKPOINT; separate zero-byte WAL. File growth includes catalog pages and can hide reused blocks.',
      blocks: 'Distinct persistent data blocks referenced by the rollup times block size; may include shared blocks, excludes catalog and WAL.',
      advisory_horizon: 'Fixed synthetic horizon with 60 region/month requests, 12 sparse requests and one full replacement.',
      advisory_space_source: firstSpace.file_growth_bytes > 0 ? 'first_initial_checkpoint_growth' : 'first_initial_referenced_data_blocks',
    },
    builds, plans,
    guards: { stale_snapshot: 'STALE', mismatched_rollup_version: 'STALE', ineligible_distinct_count: 'NO_MATCH',
      results_verified_against_facts_oracle: true },
    advisory_input, advice: adviseRollups(model, advisory_input),
  };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: {
    full: { type: 'boolean' }, rows: { type: 'string' }, samples: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('Usage: node bench/rollup-workload.mjs [--full] [--rows N] [--samples N]');
  } else {
    const rows = values.rows === undefined ? values.full ? 1_000_000 : 100_000 : Number(values.rows);
    const samples = values.samples === undefined ? values.full ? 60 : 10 : Number(values.samples);
    console.log(JSON.stringify(await runRollupWorkload({ rows, samples, repetitions: values.full ? 3 : 1 }), null, 2));
  }
}
