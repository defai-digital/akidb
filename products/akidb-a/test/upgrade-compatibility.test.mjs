// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import * as current from 'akidb-a';
import { common, permit, seed as catalogSeed } from './support/catalog.mjs';
import { loadEngine, withDirect, withFixture } from './support/duckdb.mjs';
import { metricDefinition } from './support/metrics.mjs';
import { host as runHost, request as runRequest, table as runTable } from './support/runs.mjs';

const previousCommit = '55d87e4214205b9e5c98d4f27b237ff9397dc2ea'; // v2.5.0
const previousTree = 'bab45ab50dc4407f226c667f2dabe1543e6465c2';
const previousSource = '04d5d3f66a04a014da69f03ed6e6181214534620a86355686c2859354ac7ebcc';
const prefix = 'products/akidb-a/';
const root = new URL('../../../', import.meta.url);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args], {
  cwd: root, env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' }, timeout: 5000,
});

// Read exact local Git objects. This needs the frozen release commit in the
// checkout; it uses no registry, git checkout mutation, or copied dependencies.
async function loadPrevious(folder) {
  assert.equal(git('rev-parse', '--verify', previousCommit + '^{commit}').toString().trim(), previousCommit);
  assert.equal(git('rev-parse', previousCommit + ':' + prefix.slice(0, -1)).toString().trim(), previousTree);
  const paths = git('ls-tree', '-r', '-z', '--name-only', previousCommit, '--',
    prefix + 'index.mjs', prefix + 'package.json', prefix + 'package-lock.json', prefix + 'src/')
    .toString().split('\0').filter(Boolean).sort();
  const files = paths.map(path => {
    assert.ok(path.startsWith(prefix));
    const relative = path.slice(prefix.length);
    assert.match(relative, /^(?:index\.mjs|package(?:-lock)?\.json|src\/[a-z-]+\.mjs)$/);
    return [relative, git('cat-file', 'blob', previousCommit + ':' + path)];
  });
  assert.equal(sha256(JSON.stringify(files.map(([name, bytes]) => [name, sha256(bytes)]))), previousSource);
  for (const [name, bytes] of files) {
    const target = join(folder, name);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes, { flag: 'wx' });
  }
  assert.equal(JSON.parse(await readFile(join(folder, 'package.json'), 'utf8')).version, '1.1.0-rc.1');
  return import(pathToFileURL(join(folder, 'index.mjs')).href);
}

const high = 9_007_199_254_740_993n;
const startPosition = high + 100n;
const startDay = '2026-11-01 00:00:00';
const finalTick = '2026-11-30 23:59:59.999999';
const runsPlan = { ...runRequest, rollup: true };
const event = (run_id, revision, model_id, outcome, completed_at = startDay) =>
  ({ workspace_id: 'cedar', run_id, revision: high + BigInt(revision), agent_id: null, model_id, outcome, completed_at });
const initial = [event('id', 0, 'A', 'succeeded'), event('ID', 1, 'a', 'failed', finalTick),
  event('null-model', 2, null, 'failed'), event('at-end', 3, 'future', 'succeeded', '2026-12-01 00:00:00')];
const changes = [event('id', 4, 'a', 'failed'),
  { workspace_id: 'cedar', run_id: 'null-model', revision: high + 5n, deleted: true }, initial[1]];
const rollbackChange = [event('after-rollback', 6, 'B', 'succeeded', finalTick)];
const allEvents = [...initial, ...changes, ...rollbackChange,
  { ...initial[0], workspace_id: 'CEDAR', model_id: 'private-workspace' }];

const runRow = (model_id, grouping_id, run_count, success_rate) => ({ model_id, grouping_id, run_count, success_rate });
const rowsByStage = [
  [runRow('A', '0', '1', '1.00000000'), runRow('a', '0', '1', '0.00000000'),
    runRow(null, '0', '1', '0.00000000'), runRow(null, '1', '3', '0.33333333')],
  [runRow('a', '0', '2', '0.00000000'), runRow(null, '1', '2', '0.00000000')],
  [runRow('B', '0', '1', '1.00000000'), runRow('a', '0', '2', '0.00000000'), runRow(null, '1', '3', '0.33333333')],
];

async function upgradeStore(previous, engine, filename) {
  await withFixture(engine, async connection => {
    (await connection.run(runTable)).closeSync();
    for (const row of allEvents) {
      // The raw route models a tombstone as a latest nonterminal revision.
      (await connection.run('INSERT INTO agent_runs VALUES (?, ?, ?, ?, ?, ?, ?)', [
        row.workspace_id, row.run_id, row.revision, row.agent_id ?? null, row.model_id ?? null,
        row.completed_at ?? null, row.outcome ?? null,
      ])).closeSync();
    }
  }, file => withDirect(engine, file, async read => {
    const source_id = 'upgrade-compat-fixture';
    const feeds = { snapshot: 0, changes: 0 };
    let history = initial;
    let principal = 'approved-reader';
    const snapshot = () => ({
      id: 'compat-' + history.length, observed_at: '2026-12-01T00:00:01Z', complete: true,
      position: startPosition + BigInt(history.length),
      cutoff_revision: history.reduce((max, row) => row.revision > max ? row.revision : max, 0n),
    });
    const envelope = (target, rows) => ({ source_id, version: 1, workspace_id: 'cedar', complete: true,
      snapshot_id: target.id, position: target.position, cutoff_revision: target.cutoff_revision,
      row_count: BigInt(rows.length), rows });
    const authorize = () => {
      const target = snapshot();
      return { ...runHost(read, { snapshot: target }).authorize(), source_id, principal_id: principal, policy_version: '1',
        readSnapshot() { feeds.snapshot++; return envelope(target, history); },
        readChanges(from) {
          feeds.changes++;
          const index = Number(from.position - startPosition);
          assert.equal(from.id, 'compat-' + index);
          const delta = history.slice(index).map((row, offset) => ({ ...row, position: from.position + BigInt(offset + 1) }));
          return { ...envelope(target, delta), from_snapshot_id: from.id, after: from.position };
        } };
    };
    async function chart(sdk, run) {
      const view = await sdk.openRunMaterialization({ filename, request: runsPlan, authorize,
        max_events: 32, max_storage_bytes: 1024 * 1024 });
      try { return await run(view); } finally { view.close(); }
    }
    async function verify(result, method, index) {
      assert.equal(result.method, method);
      assert.equal(result.position, String(snapshot().position));
      assert.equal(result.source.cutoff_revision, String(snapshot().cutoff_revision));
      assert.equal(result.exact, true);
      assert.deepEqual(result.rows, rowsByStage[index]);
      for (const sdk of [previous, current]) {
        const raw = await sdk.analyzeRuns(runsPlan, runHost(read, { snapshot: snapshot() }));
        assert.deepEqual(raw.rows, result.rows);
        assert.deepEqual(raw.source, result.source);
      }
    }

    await verify(await chart(previous, view => view.refresh()), 'snapshot', 0);
    assert.deepEqual(feeds, { snapshot: 1, changes: 0 });
    const fromPrevious = sha256(await readFile(filename));
    await verify(await chart(current, view => view.read()), 'current', 0);
    assert.equal(sha256(await readFile(filename)), fromPrevious);

    history = [...history, ...changes];
    await verify(await chart(current, view => view.refresh()), 'incremental', 1);
    assert.deepEqual(feeds, { snapshot: 1, changes: 1 });
    const fromCurrent = sha256(await readFile(filename));
    assert.notEqual(fromCurrent, fromPrevious);
    principal = 'another-reader';
    await assert.rejects(chart(previous, view => view.read()), { code: 'INCOMPLETE_SOURCE' });
    assert.equal(sha256(await readFile(filename)), fromCurrent);
    principal = 'approved-reader';
    await verify(await chart(previous, view => view.read()), 'current', 1);
    assert.equal(sha256(await readFile(filename)), fromCurrent);

    history = [...history, ...rollbackChange];
    await verify(await chart(previous, view => view.refresh()), 'incremental', 2);
    await verify(await chart(current, view => view.read()), 'current', 2);
    assert.deepEqual(feeds, { snapshot: 1, changes: 2 });
  }));
}

async function compareCatalog(previous, engine) {
  await withFixture(engine, catalogSeed, file => withDirect(engine, file, async read => {
    const aggregateRows = [
      { region: 'East', grouping_id: '0', orders: '1', sales: '0.20', per_unit: '0.10000000' },
      { region: 'West', grouping_id: '0', orders: '2', sales: '3.80', per_unit: '3.80000000' },
      { region: null, grouping_id: '0', orders: '2', sales: '-1.00', per_unit: '0.33333333' },
      { region: null, grouping_id: '1', orders: '5', sales: '3.00', per_unit: null },
    ];
    const cases = [
      ['analyze', { ...common, group_by: ['region'], grouping: 'rollup', metrics: ['orders', 'sales', 'per_unit'] }, aggregateRows],
      ['analyze', { ...common, group_by: ['month'], metrics: ['month_sales', 'previous_sales'] },
        [{ month: '2026-11-01', month_sales: '3.00', previous_sales: '30.01' }]],
      ['profileDataset', { ...common, field: 'region' },
        [{ value: 'West', frequency: '2' }, { value: null, frequency: '2' }, { value: 'East', frequency: '1' }]],
    ];
    for (const [operation, request, rows] of cases) {
      const results = [];
      for (const sdk of [previous, current]) {
        const dataset = sdk.registerDataset(metricDefinition);
        const grant = permit(read).authorize();
        const coverage = { start: '2026-10-01', end_exclusive: '2026-12-01' };
        const host = permit(read, { dataset, snapshot: { ...grant.snapshot, coverage }, metrics: Object.keys(dataset.metrics) });
        const { query_id, elapsed_ms, ...result } = await sdk[operation](dataset, request, host);
        assert.equal(typeof query_id, 'string');
        assert.ok(elapsed_ms >= 0);
        assert.deepEqual(result.rows, rows);
        assert.equal(result.exact, true);
        results.push(result);
        const denied = permit(() => assert.fail('A denied query reached the owner'), { dataset, metrics: [], profiles: [] });
        await assert.rejects(sdk[operation](dataset, request, denied), { code: 'ACCESS_DENIED' });
      }
      assert.deepEqual(results[0], results[1]);
    }
  }));
}

// This is an SDK source upgrade and rollback using the same installed
// DuckDB peer and Node SQLite runtime. It also exercises private format-1
// derived state. Native engine replacement and other store formats are separate.
test('pinned v2.5.0 source and the current SDK preserve authorized analytics across upgrade and rollback',
  { timeout: 25_000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'akidb-a-upgrade-'));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
    const previous = await loadPrevious(join(dir, 'previous'));
    const engine = loadEngine();
    await t.test('both versions reopen and advance the same existing SQLite materialization', () =>
      upgradeStore(previous, engine, join(dir, 'shared.sqlite')));
    await t.test('joined Decimal rollups, time windows and profiles retain exact authorized SDK results', () =>
      compareCatalog(previous, engine));
  });
