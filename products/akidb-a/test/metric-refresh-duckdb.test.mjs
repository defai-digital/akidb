// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { analyze, openMetricMaterialization } from 'akidb-a';
import { common, model, policy, tables } from './support/catalog.mjs';
import { limits, loadEngine } from './support/duckdb.mjs';

const keys = [1n, 2n, 9007199254740993n, 4n, 5n, 6n];
const statuses = ['paid', 'PAID', 'void', 'refunded'];
const times = [
  '2026-11-01 00:00:00', '2026-11-02 12:34:56', '2026-11-15 23:59:59.999999',
  '2026-11-30 23:59:59.999999', '2026-10-31 23:59:59.999999', '2026-12-01 00:00:00', null,
];
const amounts = ['0.10', '0.20', '3.70', '-1.00', null, '100.05', '0.00', '1234.56'];
const quantities = [1n, 2n, 0n, -3n, null, 9007199254740993n, -200000000n, 7n];

function deliveries() {
  let randomState = 20261219;
  const random = () => (randomState = (randomState * 48271) % 2147483647) / 2147483647;
  const pick = list => list[Math.floor(random() * list.length)];
  const states = new Map(keys.map(key => [key, {
    latest: null, next: 1n, seen: new Set(), latestEvent: null,
  }]));
  const history = [];
  let cutoff = 0n;
  let corrections = 0;
  let tombstones = 0;
  let late = 0;
  for (let i = 0; i < 48; i++) {
    const key = keys[i % keys.length];
    const step = Math.floor(i / keys.length);
    const state = states.get(key);
    let mode;
    if (step === 0 || step === 1 || step === 5) mode = 'state';
    else if (step === 2 || step === 4) mode = 'late';
    else if (step === 3) mode = 'tombstone';
    else mode = i % 7 === 0 ? 'tombstone' : i % 3 === 0 ? 'late' : 'state';
    if (mode === 'late' && (state.latest === null || state.latest <= 1n ||
        state.seen.has(state.latest - 1n))) {
      mode = 'state';
    }
    let event;
    if (mode === 'state') {
      const revision = state.next;
      state.next += 2n;
      state.seen.add(revision);
      event = {
        workspace_id: 'cedar', order_id: key, revision, status: pick(statuses),
        placed_at: pick(times), amount: pick(amounts), quantity: pick(quantities),
        visible: random() < 0.75,
      };
      if (state.latest === null || revision > state.latest) {
        if (state.latest !== null) corrections++;
        state.latest = revision;
        state.latestEvent = event;
      }
    } else if (mode === 'late') {
      const revision = state.latest - 1n;
      state.seen.add(revision);
      event = {
        workspace_id: 'cedar', order_id: key, revision, status: pick(statuses),
        placed_at: pick(times), amount: pick(amounts), quantity: pick(quantities),
        visible: random() < 0.75,
      };
      late++;
    } else {
      const revision = state.next;
      state.next += 2n;
      state.seen.add(revision);
      event = { workspace_id: 'cedar', order_id: key, revision, deleted: true };
      state.latest = revision;
      state.latestEvent = null;
      tombstones++;
    }
    history.push(event);
    if (event.revision > cutoff) cutoff = event.revision;
  }
  return { history, cutoff, corrections, tombstones, late };
}

test('every delivery agrees with a fresh DuckDB analyze over the latest state', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'akidb-a-metric-differential-'));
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
  async function read(sql, bindings = []) {
    const result = await connection.run(sql, bindings);
    try {
      return await result.getRowObjects();
    } finally {
      result.closeSync();
    }
  }
  (await connection.run(tables)).closeSync();

  const { history, cutoff, corrections, tombstones, late } = deliveries();
  const delivered = [];
  const dbLatest = new Map();
  const grant = {
    ...policy, dataset: model,
    source_id: 's1', principal_id: 'reader', policy_version: 'p1',
    snapshot: {
      id: 'v0', observed_at: policy.snapshot.observed_at,
      complete: true, cutoff_revision: 0n, position: 0n,
    },
    readSnapshot() {
      return batch(delivered);
    },
    readChanges(from) {
      if (delivered.length % 17 === 0) return null;
      const rows = delivered.slice(Number(from.position)).map((row, i) =>
        ({ ...row, position: from.position + BigInt(i + 1) }));
      return { ...batch(rows), after: from.position, from_snapshot_id: from.id };
    },
  };
  function batch(rows) {
    return {
      version: model.version, complete: true, source_id: grant.source_id,
      workspace_id: grant.workspace_id, snapshot_id: grant.snapshot.id,
      cutoff_revision: grant.snapshot.cutoff_revision, position: grant.snapshot.position,
      row_count: BigInt(rows.length), rows,
    };
  }
  const host = {
    authorize: () => ({
      dataset: model, workspace_id: grant.workspace_id, metrics: grant.metrics,
      dimensions: grant.dimensions, profiles: grant.profiles, constraints: grant.constraints,
      budget: grant.budget,
      snapshot: { id: grant.snapshot.id, observed_at: grant.snapshot.observed_at, complete: true },
      read,
    }),
  };
  const plans = [
    { ...common, metrics: ['orders', 'sales'], group_by: ['status'] },
    { ...common, metrics: ['sales', 'average'], group_by: ['day'] },
    { ...common, metrics: ['per_unit'], group_by: [] },
    { ...common, metrics: ['orders', 'sales', 'average'], group_by: ['status', 'day'], grouping: 'cube' },
    // A filtered sum and BIGINT sums and averages by month.
    { ...common, metrics: ['paid', 'units', 'mean_units'], group_by: ['month'], grouping: 'rollup' },
  ];
  for (const [i, plan] of plans.entries()) {
    charts.push(await openMetricMaterialization({
      filename: join(directory, i + '.sqlite'), model, request: plan, authorize: () => grant,
    }));
  }

  async function check(delivery) {
    const suffix = 'delivery ' + delivery;
    for (const [i, plan] of plans.entries()) {
      const incremental = await charts[i].refresh();
      const direct = await analyze(model, plan, host);
      assert.equal(incremental.method, delivery === 0 ? 'snapshot'
        : delivery % 17 === 0 ? 'snapshot' : 'incremental', suffix + ', plan ' + i);
      assert.equal(incremental.position, String(delivery), suffix + ', plan ' + i);
      assert.deepEqual(incremental.rows, direct.rows, suffix + ', plan ' + i);
      assert.deepEqual(incremental.source, direct.source, suffix + ', plan ' + i);
      assert.deepEqual(incremental.schema, direct.schema, suffix + ', plan ' + i);
    }
  }
  await check(0);

  let position = 0n;
  let cutoffRevision = 0n;
  for (const event of history) {
    delivered.push(event);
    position = BigInt(delivered.length);
    if (event.revision > cutoffRevision) cutoffRevision = event.revision;
    grant.snapshot = {
      id: 'v' + position, observed_at: policy.snapshot.observed_at,
      complete: true, cutoff_revision: cutoffRevision, position,
    };
    const key = event.order_id;
    const previous = dbLatest.get(key);
    if (!previous || event.revision > previous.revision) {
      dbLatest.set(key, { revision: event.revision, event: event.deleted === true ? null : event });
    }
    const latest = dbLatest.get(key).event;
    await read('DELETE FROM orders WHERE workspace_id = ? AND order_id = ?', ['cedar', key]);
    if (latest) {
      await read(`INSERT INTO orders VALUES (?::VARCHAR, ?::BIGINT, ?::VARCHAR, ?::TIMESTAMP,
        ?::DECIMAL(24,2), ?::BIGINT, ?::VARCHAR, ?::BOOLEAN)`, [
        'cedar', latest.order_id, null, latest.placed_at, latest.amount,
        latest.quantity, latest.status, latest.visible,
      ]);
    }
    await check(Number(position));
  }
  assert.ok(corrections > 0, 'corrections');
  assert.ok(tombstones > 0, 'tombstones');
  assert.ok(late > 0, 'late lower revisions');
  assert.ok(history.length >= 40);
  assert.equal(history.at(-1).revision <= cutoff, true);
});
