// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyze } from 'akidb-a';
import { chart, common, definition, model, permit, policy, seed } from './support/catalog.mjs';
import { loadEngine, withDirect, withFixture } from './support/duckdb.mjs';
import metadata from '../package.json' with { type: 'json' };

const executable = fileURLToPath(new URL('../bin/akidb-a.mjs', import.meta.url));
const engine = loadEngine();

function invoke(args, input = '') {
  const response = spawnSync(process.execPath, [executable, ...args], {
    input: typeof input === 'string' || Buffer.isBuffer(input) ? input : JSON.stringify(input),
    encoding: 'utf8', timeout: 20_000,
  });
  assert.ifError(response.error);
  return response;
}

function reject(args, request, error) {
  const result = invoke(args, request);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.deepEqual(JSON.parse(result.stderr), { error });
}

const hash = async path => createHash('sha256').update(await readFile(path)).digest('hex');

test('runner returns version and named error codes without local paths', () => {
  assert.equal(invoke(['--version']).stdout.trim(), metadata.version);
  assert.match(invoke(['--help']).stdout, /analyze\|profile[\s\S]*akidb-a mcp/);
  reject([], {}, 'INVALID_REQUEST');
  reject(['--sql', 'SELECT 1'], {}, 'INVALID_REQUEST');
  reject(['analyze', '--database'], {}, 'INVALID_REQUEST');
  reject(['mcp'], {}, 'INVALID_REQUEST');
  reject(['mcp', '--policy', 'nonexistent-policy', '--database', 'not-a-source'], {}, 'INVALID_POLICY');
  reject(['analyze', '--policy', 'nonexistent-policy', '--database', 'not-a-source'], {}, 'INVALID_POLICY');
});

test('an unexpected CLI failure keeps the JSON error line and prints a stack', { timeout: 20_000 }, () =>
  withFixture(engine, seed, async file => {
    const directory = dirname(file);
    const policyFile = join(directory, 'policy.json');
    await writeFile(policyFile, JSON.stringify({ ...policy, model: definition }));
    // --import takes a module specifier. A Windows path such as D:\... would
    // read as a URL with the scheme d:, so pass the file URL itself.
    const preload = new URL('./support/throw-local.mjs', import.meta.url).href;
    const result = spawnSync(process.execPath, ['--import', preload, executable, 'mcp',
      '--database', file, '--policy', policyFile], { encoding: 'utf8', timeout: 20_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    const [first, ...rest] = result.stderr.split(/\r?\n/);
    assert.equal(first, '{"error":"EXECUTION_FAILED"}');
    assert.match(rest.join('\n'), /\n\s+at /);
    assert.match(result.stderr, /TypeError: injected local owner failure/);
  }));

test('operator-selected snapshot and policy are read-only, bounded and isolated from agent JSON', () =>
  withFixture(engine, seed, async file => {
    const directory = dirname(file);
    const policyFile = join(directory, '授權 policy.json');
    const config = { ...policy, model: definition };
    const args = ['--policy', policyFile, '--database', file];
    const analyze = ['analyze', ...args];
    const profile = ['profile', ...args];
    await writeFile(policyFile, JSON.stringify(config));
    const before = await hash(file);
    const run = invoke(analyze, { ...chart, group_by: ['region'], grouping: 'rollup' });
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result.rows.at(-1).sales, '3.00');
    assert.equal(result.rows.at(-1).clients, '4');
    assert.equal(result.source.snapshot_id, config.snapshot.id);
    assert.doesNotMatch(run.stdout, /cedar|private|授權/);
    const describe = { ...common, field: 'price' };
    assert.equal(JSON.parse(invoke(profile, describe).stdout).profile.quantiles.p50, '0.10');
    for (const bad of [Buffer.from([0xfe]), '{', '[]', { ...chart, workspace_id: 'private' },
      { ...chart, database: 'other.duckdb' }, { ...chart, sql: 'SELECT 1' }]) {
      reject(analyze, bad, 'INVALID_REQUEST');
    }
    reject(analyze, ' '.repeat(65_537), 'LIMIT_EXCEEDED');
    reject(analyze, { ...chart, version: 1 }, 'VERSION_MISMATCH');
    await writeFile(policyFile, JSON.stringify({ ...config, profiles: [], metrics: ['sales'] }));
    reject(analyze, chart, 'ACCESS_DENIED');
    reject(profile, describe, 'ACCESS_DENIED');
    await writeFile(policyFile, JSON.stringify({ ...config, read: 'bad' }));
    reject(analyze, chart, 'INVALID_POLICY');
    await writeFile(policyFile, JSON.stringify({ ...config, budget: { ...config.budget, max_bytes: 20 } }));
    reject(analyze, chart, 'LIMIT_EXCEEDED');
    await writeFile(policyFile, JSON.stringify(config));
    reject(['analyze', '--policy', policyFile, '--database', join(directory, 'absent')], chart, 'INVALID_SOURCE');
    reject(['analyze', '--policy', policyFile, '--database', policyFile], chart, 'INVALID_SOURCE');
    assert.equal(await hash(file), before);
    assert.deepEqual((await readdir(directory)).sort(), ['chart.duckdb', '授權 policy.json'].sort());
  }));

test('the local owner refuses writes, external reads and configuration changes and drains in-flight work', () =>
  withFixture(engine, seed, async file => {
    const before = await hash(file);
    // The database and its own journal files are on DuckDB's allowed paths.
    const other = join(dirname(file), 'unapproved.csv');
    await writeFile(other, 'id,name\n1,example\n');
    await withDirect(engine, file, async read => {
      for (const sql of ['DELETE FROM orders', 'SET enable_external_access=true',
        'SET threads=16', 'SET memory_limit=\'1GB\'', 'SET temp_directory=\'tmp\'']) {
        await assert.rejects(read(sql, []));
      }
      await assert.rejects(read('SELECT * FROM read_blob(?)', [other]), /Permission Error/);
      await assert.rejects(read('SELECT * FROM read_csv_auto(?)', [other]), /Permission Error/);
      const started = read('SELECT count(*) AS n FROM orders', []);
      assert.throws(() => read('SELECT 1', []), { code: 'OWNER_BUSY' });
      assert.equal((await started)[0].n, 10n);
      const abort = new AbortController();
      const pending = read('SELECT sum(sqrt(i)) FROM range(10000000) t(i)', [], abort.signal);
      abort.abort();
      await assert.rejects(pending, error => error === abort.signal.reason);
      const next = new AbortController();
      await assert.rejects(read('SELECT CAST(? AS INTEGER)', ['bad'], next.signal), /conversion/i);
      assert.deepEqual(await read('SELECT CAST(? AS INTEGER) AS n', [17], next.signal), [{ n: 17 }]);
    });
    assert.equal(await hash(file), before);
  }));

test('repeated local reads bind every parameter again across workspaces, errors and cancellation', () =>
  withFixture(engine, `
    CREATE TABLE events(workspace VARCHAR, category VARCHAR, sold DATE, amount INTEGER);
    INSERT INTO events VALUES ('cedar', '東京🦆', '2026-01-15', 10),
      ('CEDAR', '東京🦆', '2026-01-15', 20), ('cedar', NULL, '2026-02-20', 30);`,
  file => withDirect(engine, file, async read => {
    const sql = `SELECT amount FROM events WHERE workspace = ?::VARCHAR
      AND category IS NOT DISTINCT FROM ?::VARCHAR AND sold = ?::DATE`;
    const first = ['cedar', '東京🦆', '2026-01-15'];
    const next = ['CEDAR', '東京🦆', '2026-01-15'];
    const query = (values, controller = new AbortController()) => read(sql, values, controller.signal);
    assert.deepEqual(await query(first), [{ amount: 10 }]);
    assert.deepEqual(await query(next), [{ amount: 20 }]);
    assert.deepEqual(await query(['cedar', null, '2026-02-20']), [{ amount: 30 }]);
    await assert.rejects(query(['cedar', null]));
    assert.deepEqual(await query(first), [{ amount: 10 }]);
    await assert.rejects(query(['cedar', null, 'bad-date']), /conversion/i);
    assert.deepEqual(await query(next), [{ amount: 20 }]);
    const cancel = new AbortController();
    const pending = query(first, cancel);
    cancel.abort();
    await assert.rejects(pending, error => error === cancel.signal.reason);
    assert.deepEqual(await query(next), [{ amount: 20 }]);
  })));

test('the local owner bounds prepared handles and discards them on failures and direct calls', async () => {
  const prepared = [];
  const live = new Set();
  const closed = [];
  const cancel = new AbortController();
  let interrupts = 0;
  const connection = {
    async prepare(sql) {
      prepared.push(sql);
      let bound;
      const statement = {
        statementType: 1, parameterCount: 1,
        bind([value]) {
          assert.equal(bound, undefined);
          bound = value;
          if (value === 'bad') throw new Error('bind failed');
        },
        clearBindings() { bound = undefined; },
        start() {
          const value = bound;
          return {
            getResult: async () => ({
              async getRowObjects() {
                if (value === 'fail') throw new Error('read failed');
                if (value === 'cancel') cancel.abort();
                return [{ value }];
              },
              closeSync() {},
            }),
            closeSync() {},
          };
        },
        destroySync() { assert.ok(live.delete(statement)); },
      };
      live.add(statement);
      return statement;
    },
    async run() {
      assert.equal(live.size, 0);
      return { getRowObjects: async () => [], closeSync() {} };
    },
    interrupt() { interrupts++; },
    closeSync() { assert.equal(live.size, 0); closed.push('connection'); },
  };
  const db = { connect: async () => connection, closeSync: () => closed.push('database') };
  const api = { StatementType: { SELECT: 1 }, DuckDBInstance: { create: async () => db } };
  await assert.rejects(withDirect({ api }, 'approved', async read => {
    const query = (key, value) => read(`SELECT ? AS ${key}`, [value], new AbortController().signal);
    for (const [i, key] of [...'abacb'].entries()) {
      assert.deepEqual(await query(key, i), [{ value: i }]);
      assert.ok(live.size <= 2);
    }
    assert.deepEqual(prepared, ['SELECT ? AS a', 'SELECT ? AS b', 'SELECT ? AS c', 'SELECT ? AS b']);
    await read('SELECT 1', []);
    await query('x'.repeat(16_384), 1);
    assert.equal(live.size, 0);
    for (const [value, message] of [['bad', /bind failed/], ['fail', /read failed/]]) {
      await query('a', 1);
      await assert.rejects(query('a', value), message);
      assert.equal(live.size, 0);
    }
    await query('a', 2);
    const count = prepared.length;
    await assert.rejects(read('SELECT ? AS a', ['cancel'], cancel.signal), error => error === cancel.signal.reason);
    assert.equal(prepared.length, count);
    assert.equal(interrupts, 1);
    assert.equal(live.size, 0);
    await query('a', 3);
    throw new Error('worker failed');
  }), /worker failed/);
  assert.deepEqual(closed, ['connection', 'database']);
});

test('a cancelled local read stops at the next native boundary and drains before closing', async () => {
  for (const [phase, beforeAbort, afterAbort] of [
    ['before', [], []],
    ['preparing', ['prepare'], ['statement']],
    ['running', ['prepare', 'bind', 'start'], ['pending', 'statement', 'result']],
    ['converting', ['prepare', 'bind', 'start', 'pending', 'statement', 'convert'], ['result']],
  ]) {
    const controller = new AbortController();
    const release = Promise.withResolvers();
    const started = Promise.withResolvers();
    const events = [];
    const pause = async step => {
      if (phase === step) {
        started.resolve();
        await release.promise;
      }
    };
    const nativeResult = {
      async getRowObjects() {
        events.push('convert');
        await pause('converting');
        return [{ valid_source: true, valid_grain: true, valid_relationships: true,
          output_rows: 1n, level_id: 0n, m0_0: '1' }];
      },
      closeSync: () => events.push('result'),
    };
    const statement = {
      bind: () => events.push('bind'),
      start() {
        events.push('start');
        return {
          async getResult() {
            await pause('running');
            return nativeResult;
          },
          closeSync: () => events.push('pending'),
        };
      },
      destroySync: () => events.push('statement'),
    };
    const connection = {
      async prepare() {
        events.push('prepare');
        await pause('preparing');
        return statement;
      },
      interrupt: () => events.push('interrupt'),
      closeSync: () => events.push('connection'),
    };
    const db = { connect: async () => connection, closeSync: () => events.push('database') };
    const api = { DuckDBInstance: { create: async () => db } };
    if (phase === 'before') controller.abort();
    let localRead;
    let pending;
    const work = withDirect({ api }, 'approved', read => {
      localRead = read;
      const owner = permit((...args) => {
        pending = read(...args);
        return pending;
      });
      return analyze(model, { ...chart, metrics: ['orders'] }, { ...owner, signal: controller.signal });
    });
    if (phase !== 'before') {
      await started.promise;
      controller.abort();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(events, [...beforeAbort, 'interrupt']);
      assert.throws(() => localRead('SELECT 1', []), { code: 'OWNER_BUSY' });
      await assert.rejects(analyze(model, chart, permit(localRead)), { code: 'OWNER_BUSY' });
      release.resolve();
      await assert.rejects(pending, { code: 'CANCELLED' });
    }
    await assert.rejects(work, { code: 'CANCELLED' });
    assert.deepEqual(events, phase === 'before' ? ['connection', 'database'] :
      [...beforeAbort, 'interrupt', ...afterAbort, 'connection', 'database']);
  }
});

test('real short receipt passes inspection but cannot satisfy the duration gate, even relabeled', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'akidb-a-soak-'));
  try {
    const driver = fileURLToPath(new URL('../bench/soak.mjs', import.meta.url));
    const verifier = fileURLToPath(new URL('../scripts/qualify-soak.mjs', import.meta.url));
    const trial = spawnSync(process.execPath, [driver, '--seconds', '2'], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(trial.status, 0, trial.stderr);
    const path = join(directory, 'receipt.json');
    const verify = (...args) => spawnSync(process.execPath, [verifier, ...args], { encoding: 'utf8' });
    await writeFile(path, trial.stdout);
    const inspection = verify('--inspect', path);
    assert.equal(inspection.status, 0, inspection.stderr);
    assert.equal(JSON.parse(inspection.stdout).platform_durations_verified, false);
    assert.equal(verify(path).status, 1);
    assert.equal(verify(path, path, path).status, 1);
    for (const edit of [
      r => { r.completed_24h = true; r.mode = 'candidate-24h'; r.requested_ms = 86_400_000; },
      r => { r.after.sdk_sha256 = 'unrelated'; },
      r => { r.runtime.failed++; },
      r => { r.counts.rebuild_comparisons--; },
      r => { r.max_wave_gap_ms = 30_000; },
      r => { r.max_wave_gap_ms = true; },
      r => { r.max_wave_gap_ms = r.elapsed_monotonic_ms + 1; },
      r => { r.elapsed_monotonic_ms = String(r.elapsed_monotonic_ms); },
      r => { r.runtime.cache_bytes = null; },
      r => { r.runtime.cache_bytes = 1; },
      r => { r.runtime.cache_entries = 0; },
      r => { r.runtime.cache_entries++; },
      r => { r.runtime.evictions++; },
      r => { r.runtime.queue_wait_ms = -1; },
      r => { r.runtime.queue_wait_ms = r.elapsed_monotonic_ms * (r.runtime.peak_queued + 1); },
      r => { r.runtime.queue_wait_ms = r.wave_ms.max * r.counts.waves * r.runtime.peak_queued + 2; },
      r => { r.peak_store_bytes = -1; },
      r => { r.capacity.max_queued = 1; },
      r => { r.wave_ms.p95 = 0; },
      r => { r.wave_ms.p95 = r.wave_ms.max + 1000; },
      r => { r.machine.cpu = null; },
      r => { r.machine.platform = 'win32'; r.machine.os = 'Ubuntu 24.04'; },
      r => { r.cpu_us.system = -1; },
      r => { delete r.cpu_us; },
      r => { r.cpu_us.user = String(r.cpu_us.user); },
      r => {
        // Keep the original counters. There cannot be a whole minute of
        // work with this few waves at the recorded maximum gap.
        r.requested_ms = r.elapsed_monotonic_ms = r.elapsed_wall_ms = 60_000;
        r.finished = new Date(Date.parse(r.started) + 60_000).toISOString();
        r.max_wave_gap_ms = 1000;
      },
    ]) {
      const report = JSON.parse(trial.stdout);
      edit(report);
      await writeFile(path, JSON.stringify(report));
      const denied = verify('--inspect', path);
      assert.equal(denied.status, 1);
      assert.equal(JSON.parse(denied.stderr).error, 'SOAK_VERIFICATION_FAILED');
    }
  } finally {
    await rm(directory, { recursive: true, maxRetries: 3 });
  }
});
