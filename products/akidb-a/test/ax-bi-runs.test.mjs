// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeRuns, profileRuns } from 'akidb-a';
import { loadEngine, withFixture, withOwner } from './support/duckdb.mjs';
import { expected, host, request, seed, snapshot } from './support/runs.mjs';

const engine = loadEngine(true);
const chart = { ...request, rollup: true };

// Reference for this clean snapshot. Pick the last payload with arg_max,
// execute detail and total separately, and compute the scaled decimal in
// DuckDB with HUGEINT arithmetic, independently of the SDK's BigInt code.
async function reference(read, scope) {
  const args = [scope.workspace_id, scope.snapshot.cutoff_revision, chart.period.start, chart.period.end_exclusive];
  const results = [];
  for (const total of [false, true]) {
    const sql = `WITH current_state AS (
      SELECT arg_max(struct_pack(model := model_id, state := outcome, finished := completed_at), revision) AS v
      FROM main.agent_runs
      WHERE workspace_id COLLATE "binary" = ? AND revision <= ?::BIGINT
      GROUP BY run_id COLLATE "binary"
    ), counts AS (
      SELECT ${total ? 'NULL::VARCHAR' : 'v.model COLLATE "binary"'} AS model_id,
             count(*) AS n, count(*) FILTER (WHERE v.state COLLATE "binary" = 'succeeded') AS wins
      FROM current_state
      WHERE v.state COLLATE "binary" IN ('succeeded','failed')
        AND v.finished >= ?::TIMESTAMP AND v.finished < ?::TIMESTAMP
      ${total ? '' : 'GROUP BY 1'}
    ), ratios AS (
      SELECT *, wins::HUGEINT * 100000000 // nullif(n, 0) AS q,
                wins::HUGEINT * 100000000 % nullif(n, 0) AS r FROM counts
    )
    SELECT model_id, n, (q + CASE WHEN 2*r > n OR (2*r = n AND q % 2 = 1)
                THEN 1 ELSE 0 END)::BIGINT AS scaled
    FROM ratios ORDER BY model_id ASC NULLS LAST`;
    for (const { model_id, n, scaled } of await read(sql, args)) {
      assert.equal(typeof n, 'bigint');
      results.push({
        model_id, grouping_id: total ? '1' : '0', run_count: String(n),
        success_rate: scaled === null ? null : String(scaled).padStart(9, '0').replace(/(.)(.{8})$/, '$1.$2'),
      });
    }
  }
  return results;
}

test('AX BI chart-v1 shadow comparison is reversible and never replaces or retries the authorized read', async () => {
  await withFixture(engine, seed, file => withOwner(engine, file, async read => {
    let originalReads = 0;
    let candidateReads = 0;
    let permitted = true;
    // The test fixture keeps the file immutable and only grants this chart.
    const render = async (shadow, workspace_id = 'cedar') => {
      if (!permitted) throw new Error('denied');
      const scope = { workspace_id, snapshot };
      const displayed = await reference((...args) => {
        originalReads++;
        return read(...args);
      }, scope);
      if (shadow) {
        const candidate = await analyzeRuns(chart, host((...args) => {
          candidateReads++;
          return read(...args);
        }, scope));
        assert.deepEqual(candidate.rows, displayed);
        assert.equal(candidate.source.snapshot_id, snapshot.id);
      }
      return displayed;
    };
    const baseline = await render(false);
    assert.deepEqual(baseline, [
      ...expected.map(row => ({ ...row, grouping_id: '0' })),
      { model_id: null, grouping_id: '1', success_rate: '0.20000000', run_count: '10' },
    ]);
    assert.deepEqual(await render(true), baseline);
    assert.deepEqual(await render(false), baseline);
    assert.deepEqual([originalReads, candidateReads], [6, 1]);
    await render(true, 'empty');
    await render(true, 'nulls');
    permitted = false;
    await assert.rejects(render(true), /denied/);
    assert.deepEqual([originalReads, candidateReads], [10, 3]);
  }));
});

test('AX BI preserves exact cutoff bindings, rejects conflicting revisions and keeps evidence separate', async () => {
  await withFixture(engine, seed, file => withOwner(engine, file, async read => {
    const { rows } = await analyzeRuns(request, host(read, {
      workspace_id: 'large', snapshot: { ...snapshot, cutoff_revision: 9007199254740993n },
    }));
    assert.deepEqual(rows, [expected[0]]);
    await assert.rejects(analyzeRuns(chart, host(read, { workspace_id: 'conflict' })),
      { code: 'CONFLICTING_REVISION' });
    const refs = await read(`SELECT reference FROM evidence
      WHERE workspace_id = ? AND run_id = ? ORDER BY reference`, ['cedar', '1']);
    assert.deepEqual(refs, [{ reference: 'first' }, { reference: 'second' }]);
    const summary = await analyzeRuns(chart, host(read, { run_partitions: 3 }));
    assert.equal(summary.rows.at(-1).run_count, '10');
    assert.equal(summary.rows.at(-1).success_rate, '0.20000000');
    const { dataset, period, mode, budget } = chart;
    const days = await profileRuns({ dataset, period, mode, budget, field: 'day' }, host(read));
    assert.equal(days.profile.quantiles.p50, '2026-11-02');
  }));
});

test('concurrent charts isolate workspaces, report admission failures and recover after cancellation', async () => {
  const scopes = [
    ['cedar', '10', '0.20000000'], ['CEDAR', '1', '0.00000000'],
    ['nulls', '3', '0.33333333'], ['empty', '0', null],
  ];
  const total = { ...request, group_by: [] };
  await withFixture(engine, seed, file => withOwner(engine, file, async read => {
    let attempts = 0;
    let busy = 0;
    const observe = async (...args) => {
      attempts++;
      try {
        return await read(...args);
      } catch (error) {
        if (error.code === 'BUSY') busy++;
        throw error;
      }
    };
    // Submit together, without queuing or retry. Observe the actual owner
    // limit so the SDK does not hard-code the owner's concurrency policy.
    const results = await Promise.allSettled(Array.from({ length: 16 }, (_, i) =>
      analyzeRuns(total, host(observe, { workspace_id: scopes[i % scopes.length][0] }))));
    assert.equal(attempts, results.length);
    assert.ok(busy > 0 && busy < attempts);
    assert.equal(results.filter(r => r.status === 'rejected').length, busy);
    for (const [i, result] of results.entries()) {
      if (result.status === 'rejected') {
        assert.equal(result.reason.code, 'OWNER_BUSY');
      } else {
        const [, run_count, success_rate] = scopes[i % scopes.length];
        assert.deepEqual(result.value.rows, [{ run_count, success_rate }]);
      }
    }

    const caller = new AbortController();
    let pending;
    const interrupted = analyzeRuns(total, {
      signal: caller.signal,
      ...host((...args) => {
        pending = read(...args);
        queueMicrotask(() => caller.abort());
        return pending;
      }),
    });
    const sibling = analyzeRuns(total, host(read, { workspace_id: 'CEDAR' }));
    const [, completed] = await Promise.all([assert.rejects(interrupted, { code: 'CANCELLED' }), sibling]);
    await assert.rejects(pending, { code: 'CANCELLED' });
    assert.deepEqual(completed.rows, [{ run_count: '1', success_rate: '0.00000000' }]);
    assert.deepEqual((await analyzeRuns(total, host(read))).rows,
      [{ run_count: '10', success_rate: '0.20000000' }]);
  }));
});

test('the chart owner drains an interrupted read and accepts the next statement', { timeout: 10_000 }, async () => {
  // The view has one row. Computing its ID takes long enough to interrupt
  // without constructing a large result or retaining a large working set.
  const slow = `CREATE VIEW agent_runs AS SELECT 'cedar' AS workspace_id,
    sum(i % 97)::VARCHAR AS run_id, 1::BIGINT AS revision,
    'ops' AS agent_id, 'A' AS model_id, TIMESTAMP '2026-11-02' AS completed_at,
    'succeeded' AS outcome FROM range(1000000000) r(i)`;
  await withFixture(engine, slow, file => withOwner(engine, file, async read => {
    const caller = new AbortController();
    let pending;
    const owner = host((...args) => {
      pending = read(...args);
      setTimeout(() => caller.abort(), 15);
      return pending;
    });
    await assert.rejects(analyzeRuns(chart, { ...owner, signal: caller.signal }), { code: 'CANCELLED' });
    await assert.rejects(pending, { code: 'CANCELLED' });
    assert.deepEqual(await read('SELECT 1::BIGINT AS item', []), [{ item: 1n }]);
  }));
});
