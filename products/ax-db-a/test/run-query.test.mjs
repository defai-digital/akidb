// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeRuns, profileRuns } from '../index.mjs';
import { loadEngine, withDirect, withFixture } from './support/duckdb.mjs';
import { expected, host, request, seed, snapshot, table } from './support/runs.mjs';

const engine = loadEngine();

test('profiles use the same latest states, retain missing values and weight day quartiles by runs', async () => {
  const { dataset, period, mode, budget } = request;
  const plan = { dataset, period, mode, budget, field: 'model_id' };
  await withFixture(engine, seed, file => withDirect(engine, file, async read => {
    const report = await profileRuns(plan, host(read, { workspace_id: 'nulls', run_partitions: 3 }));
    assert.deepEqual(report.profile, {
      field: 'model_id', method: 'exact_frequency_table', sampled: false,
      run_count: '3', missing: '1', distinct: '2', range: null, quantiles: null,
    });
    assert.deepEqual(report.rows, [
      { model_id: 'A', run_count: '1' }, { model_id: 'a', run_count: '1' }, { model_id: null, run_count: '1' },
    ]);
    const days = await profileRuns({ ...plan, field: 'day' }, host(read));
    assert.equal(days.profile.run_count, '10');
    assert.equal(days.profile.missing, '0');
    assert.deepEqual(days.profile.range, { min: '2026-11-01', max: '2026-11-30' });
    assert.deepEqual(days.profile.quantiles,
      { method: 'nearest_rank', p25: '2026-11-02', p50: '2026-11-02', p75: '2026-11-02' });
    const empty = await profileRuns(plan, host(read, { workspace_id: 'empty' }));
    assert.deepEqual(empty.warnings, ['NO_ELIGIBLE_RUNS']);
    assert.deepEqual(empty.rows, []);
    await assert.rejects(profileRuns({ ...plan, budget: { ...budget, max_rows: 1 } }, host(read)),
      { code: 'LIMIT_EXCEEDED' });
  }));
});

test('latest eligible state, case-sensitive scope, snapshot cutoff, UTC dates and exact totals', async () => {
  await withFixture(engine, seed, file => withDirect(engine, file, async read => {
    const run = (overrides, workspace_id = 'cedar', cutoff_revision = 8n) =>
      analyzeRuns({ ...request, ...overrides }, host(read, {
        workspace_id, snapshot: { ...snapshot, cutoff_revision },
      }));

    const result = await run({});
    assert.deepEqual(result.rows, expected);
    assert.deepEqual(result.schema.map(c => [c.name, c.type, c.version]), [
      ['model_id', 'VARCHAR', undefined], ['success_rate', 'DECIMAL(9,8)', 1], ['run_count', 'BIGINT', 1],
    ]);
    assert.deepEqual((await run({ group_by: [] })).rows, [{ success_rate: '0.20000000', run_count: '10' }]);
    assert.deepEqual((await run({ group_by: ['day'], metrics: ['run_count'] })).rows, [
      { day: '2026-11-01', run_count: '1' },
      { day: '2026-11-02', run_count: '8' },
      { day: '2026-11-30', run_count: '1' },
    ]);
    assert.deepEqual((await run({ metrics: ['success_rate'] }, 'CEDAR')).rows,
      [{ model_id: 'foreign', success_rate: '0.00000000' }]);
    const large = await run({}, 'large', 9007199254740993n);
    assert.deepEqual(large.rows, [expected[0]]);
    assert.equal(large.source.cutoff_revision, '9007199254740993');
    assert.deepEqual((await run({ group_by: [] }, 'cedar', 1n)).rows,
      [{ success_rate: '0.25000000', run_count: '12' }]);

    for (const workspace of ['empty', 'missing']) {
      assert.deepEqual((await run({}, workspace)).rows, []);
      assert.deepEqual((await run({ group_by: [] }, workspace)).rows, [{ success_rate: null, run_count: '0' }]);
      assert.deepEqual((await run({ rollup: true }, workspace)).rows, [
        { model_id: null, grouping_id: '1', success_rate: null, run_count: '0' },
      ]);
    }
    for (const workspace of ['missing-time', 'missing-revision', 'missing-run']) {
      await assert.rejects(run({}, workspace), { code: 'INVALID_SOURCE' });
    }
    for (const workspace of ['other', 'conflict']) {
      await assert.rejects(run({}, workspace), { code: 'CONFLICTING_REVISION' });
    }
    await assert.rejects(run({}, 'cedar', 9n), { code: 'CONFLICTING_REVISION' });
    await assert.rejects(run({ budget: { ...request.budget, max_rows: 1 } }), { code: 'LIMIT_EXCEEDED' });
    assert.deepEqual((await run({ budget: { ...request.budget, max_rows: 2 } })).rows, expected);
  }));
});

test('real NULLs remain distinct from rolled keys, with ratios of sums at every level', async () => {
  await withFixture(engine, seed, file => withDirect(engine, file, async read => {
    const result = await analyzeRuns({ ...request, group_by: ['agent_id', 'model_id'], rollup: true },
      host(read, { workspace_id: 'nulls' }));
    assert.deepEqual(result.rows.map(r => Object.values(r)), [
      ['ops', 'A', '0', '0.00000000', '1'],
      [null, 'a', '0', '0.00000000', '1'],
      [null, null, '0', '1.00000000', '1'],
      ['ops', null, '1', '0.00000000', '1'],
      [null, null, '1', '0.50000000', '2'],
      [null, null, '3', '0.33333333', '3'],
    ]);
  }));
});

test('an empty view with drifted revision or time types cannot silently return zero', async () => {
  for (const [from, to] of [['BIGINT', 'DOUBLE'], ['TIMESTAMP', 'DATE']]) {
    await withFixture(engine, table.replace(from, to), file => withDirect(engine, file, read =>
      assert.rejects(analyzeRuns(request, host(read)), { code: 'INVALID_SOURCE' })));
  }
});

test('hashing whole runs preserves revisions, rollups, binary order and integrity across batches', async () => {
  const extra = `INSERT INTO agent_runs VALUES
    ('cedar','16',1,NULL,'🐈','2026-11-02','failed'),
    ('cedar','17',1,NULL,'Ａ','2026-11-02','succeeded'),
    ('cedar','18',1,NULL,NULL,'2026-11-02','failed')`;
  await withFixture(engine, seed + extra, file => withDirect(engine, file, async read => {
    const split = host(read, { run_partitions: 4 });
    for (const group_by of [[], ['model_id'], ['day', 'agent_id', 'model_id']]) {
      const plan = { ...request, group_by, rollup: group_by.length > 0 };
      const single = await analyzeRuns(plan, host(read));
      const batched = await analyzeRuns(plan, split);
      assert.deepEqual(batched.rows, single.rows);
      assert.equal(batched.run_partitions, 4);
      assert.equal(batched.rows.at(-1).success_rate, '0.23076923');
    }
    for (const [workspace_id, code] of [['conflict', 'CONFLICTING_REVISION'], ['missing-run', 'INVALID_SOURCE']]) {
      await assert.rejects(analyzeRuns(request, host(read, { workspace_id, run_partitions: 3 })), { code });
    }
  }));
});
