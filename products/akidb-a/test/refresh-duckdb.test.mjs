// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { analyzeRuns, openRunMaterialization } from 'akidb-a';
import { limits, loadEngine } from './support/duckdb.mjs';
import { host, request, snapshot, table } from './support/runs.mjs';

const base = 9007199254740993n;
const start = '2026-11-01 00:00:00';
const last = '2026-11-30 23:59:59.999999';
const outside = '2026-12-01 00:00:00';

function deliveries() {
  const row = {
    workspace_id: 'cedar', run_id: 'run', revision: base, agent_id: null, model_id: null,
    completed_at: start, outcome: 'succeeded',
  };
  const deleted = { workspace_id: 'cedar', run_id: row.run_id, revision: base + 5n, deleted: true };
  const rows = [
    row, row, { ...row, revision: base + 2n, completed_at: outside },
    { ...row, revision: base + 1n, completed_at: last },
    { ...row, revision: base + 3n, completed_at: last, model_id: 'A', outcome: 'failed' },
    { ...row, revision: base + 4n, completed_at: outside },
    deleted, deleted, row, { ...row, revision: base + 6n, model_id: 'a' },
    { ...row, run_id: 'RUN', model_id: 'A' },
    { ...row, run_id: 'in-flight', completed_at: null, outcome: 'running' },
    { ...row, run_id: 'old', completed_at: '2026-10-31 23:59:59.999999' },
    { ...row, run_id: 'case', outcome: 'SUCCEEDED' },
  ];
  for (let i = 0; i < 48; i++) {
    const key = { workspace_id: 'cedar', run_id: String(i % 11), revision: base + BigInt(i + 10) };
    rows.push(i % 13 === 0 ? { ...key, deleted: true } : {
      ...key, agent_id: ['beta', '🦉', '東京', null][i % 4], model_id: ['A', 'a', null][i % 3],
      completed_at: [last, outside, start, start, last][i % 5],
      outcome: ['succeeded', 'failed', null, 'succeeded', 'failed', 'failed', 'succeeded'][i % 7],
    });
  }
  return rows;
}

test('every delivery agrees with a full reverse-order rebuild and a fresh DuckDB SDK query', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'akidb-a-differential-'));
  const { api } = loadEngine();
  const db = await api.DuckDBInstance.create(':memory:', limits);
  const connection = await db.connect();
  const charts = [];
  t.after(async () => {
    connection.closeSync();
    db.closeSync();
    for (const chart of charts) chart.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  async function read(sql, bindings) {
    const result = await connection.run(sql, bindings);
    try {
      return await result.getRowObjects();
    } finally {
      result.closeSync();
    }
  }
  await read(table);
  const history = [];
  let position = base;
  let cutoff_revision = 0n;
  const grant = {
    ...host(read).authorize(), source_id: 's1', principal_id: 'reader', policy_version: 'p1',
    readSnapshot() {
      return batch(history.toReversed());
    },
    readChanges(from) {
      if (history.length % 17 === 0) return null;
      return { ...batch([{ ...history.at(-1), position }]), from_snapshot_id: from.id, after: from.position };
    },
  };
  function batch(events) {
    return {
      version: 1, complete: true, source_id: grant.source_id, workspace_id: grant.workspace_id,
      snapshot_id: grant.snapshot.id, position, cutoff_revision, row_count: BigInt(events.length),
      rows: (async function* () {
        for (let i = 0; i < events.length; i += 7) yield events.slice(i, i + 7);
      })(),
    };
  }
  const plans = [
    { ...request, group_by: ['agent_id', 'model_id', 'day'], rollup: true },
    { ...request, group_by: ['day', 'agent_id'], metrics: ['run_count'] },
    { ...request, group_by: [], metrics: ['success_rate'] },
  ];
  for (const plan of plans) {
    for (let i = 0; i < 2; i++) charts.push(await openRunMaterialization({
      request: plan, filename: join(directory, charts.length + '.sqlite'), authorize: () => grant,
    }));
  }
  const verifying = await openRunMaterialization({
    request: plans[0], filename: join(directory, charts.length + '.sqlite'),
    authorize: () => grant, verify_every: 1,
  });
  charts.push(verifying);
  for (const row of [null, ...deliveries()]) {
    if (row) {
      history.push(row);
      position++;
      if (row.revision > cutoff_revision) cutoff_revision = row.revision;
      // The SQL v1 model represents a tombstone by a latest nonterminal
      // revision. The independent full scan sees the entire delivered prefix.
      await read('INSERT INTO agent_runs VALUES (?, ?, ?, ?, ?, ?, ?)', [
        row.workspace_id, row.run_id, row.revision, row.agent_id ?? null, row.model_id ?? null,
        row.completed_at ?? null, row.outcome ?? null,
      ]);
    }
    grant.snapshot = { ...snapshot, id: 'v' + position, cutoff_revision, position };
    let directRows;
    for (const [i, plan] of plans.entries()) {
      const incremental = await charts[i * 2].refresh();
      const full = charts[i * 2 + 1];
      full.clear();
      const rebuilt = await full.refresh();
      const direct = await analyzeRuns(plan, host(read, { snapshot: grant.snapshot }));
      const where = `delivery ${history.length}, plan ${i}`;
      assert.equal(incremental.method, history.length % 17 ? 'incremental' : 'snapshot', where);
      assert.equal(incremental.position, String(position), where);
      assert.deepEqual(incremental.source, direct.source, where);
      assert.equal(rebuilt.method, 'snapshot', where);
      assert.deepEqual(incremental.rows, rebuilt.rows, where);
      assert.deepEqual(incremental.rows, direct.rows, where);
      if (i === 0) directRows = direct.rows;
    }
    const checked = await verifying.refresh();
    const where = `delivery ${history.length}, verified plan 0`;
    assert.equal(checked.method, history.length % 17 ? 'incremental' : 'snapshot', where);
    assert.equal(checked.verified, history.length % 17 ? true : undefined, where);
    assert.deepEqual(checked.rows, directRows, where);
  }
});
