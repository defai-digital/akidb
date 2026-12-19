// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openMetricMaterialization } from 'akidb-a';
import { common, model, policy } from './support/catalog.mjs';
import { metricModel } from './support/metrics.mjs';

const request = {
  ...common, metrics: ['orders', 'sales', 'paid', 'average', 'per_unit'], group_by: ['status'],
};
const fact = {
  workspace_id: 'cedar', order_id: 1n, revision: 1n, status: 'paid',
  placed_at: '2026-11-01 12:00:00', amount: '0.10', quantity: 1n, visible: true,
};
const first = [{ status: 'paid', orders: '1', sales: '0.10', paid: '0.10',
  average: '0.10000000', per_unit: '0.10000000' }];
const second = [{ status: 'void', orders: '1', sales: '0.30', paid: null,
  average: '0.30000000', per_unit: '0.10000000' }];
const rejects = (value, code) => assert.rejects(value, { name: 'AnalysisError', code, message: code });

function source(events = [], constraints = policy.constraints) {
  const loads = { full: 0, changes: 0 };
  let position = BigInt(events.length);
  let cutoff_revision = events.reduce((max, row) => row.revision > max ? row.revision : max, 0n);
  const grant = {
    ...policy, dataset: model,
    source_id: 'private-stream', principal_id: 'private-owner', policy_version: 'private-policy',
    constraints,
    snapshot: {
      id: 'v' + events.length, observed_at: policy.snapshot.observed_at,
      complete: true, cutoff_revision, position,
    },
    readSnapshot() {
      loads.full++;
      return batch(events);
    },
    readChanges(from) {
      loads.changes++;
      const rows = events.slice(Number(from.position)).map((row, i) =>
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
  function append(...rows) {
    events.push(...rows);
    position = BigInt(events.length);
    cutoff_revision = events.reduce((max, row) => row.revision > max ? row.revision : max, 0n);
    grant.snapshot = {
      id: 'v' + events.length, observed_at: policy.snapshot.observed_at,
      complete: true, cutoff_revision, position,
    };
  }
  return { append, batch, grant, loads, events };
}

async function setup(t, events, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'akidb-a-metric-refresh-'));
  const filename = join(directory, 'chart.sqlite');
  const feed = source(events);
  const charts = [];
  t.after(async () => {
    for (const chart of charts) chart.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  async function open(overrides = {}) {
    const chart = await openMetricMaterialization({
      model, request, filename, authorize: () => feed.grant, ...overrides,
    });
    charts.push(chart);
    return chart;
  }
  return { ...feed, open, filename };
}

test('revisions replace, ignore late lower values, retain tombstones and reopen after commit', async t => {
  const { append, events, grant, loads, open, filename } = await setup(t, [{ ...fact, revision: 5n }]);
  const chart = await open();
  await rejects(chart.read(), 'INCOMPLETE_SOURCE');
  const initial = await chart.refresh();
  assert.equal(initial.method, 'snapshot');
  assert.deepEqual(initial.rows, first);
  assert.deepEqual(initial.metric_versions, { orders: 1, sales: 3, paid: 1, average: 1, per_unit: 1 });
  assert.doesNotMatch(JSON.stringify(initial), /private-|cedar/);
  assert.doesNotMatch((await readFile(filename)).toString(), /private-|cedar/);
  assert.deepEqual(await chart.refresh(), { ...initial, method: 'current' });

  append({ ...fact, revision: 3n, amount: '0.99', status: 'paid' });
  const late = await chart.refresh();
  assert.equal(late.method, 'incremental');
  assert.deepEqual(late.rows, first);

  append({ ...fact, revision: 6n, status: 'void', amount: '0.30', quantity: 3n });
  const corrected = await chart.refresh();
  assert.equal(corrected.method, 'incremental');
  assert.deepEqual(corrected.rows, second);

  const deletion = { workspace_id: 'cedar', order_id: fact.order_id, revision: 7n, deleted: true };
  append(deletion);
  const deleted = await chart.refresh();
  assert.equal(deleted.method, 'incremental');
  assert.deepEqual(deleted.rows, []);
  append(deletion);
  assert.deepEqual((await chart.refresh()).rows, []);

  // A repeated revision with a different payload conflicts even against a tombstone.
  const beforeConflict = grant.snapshot;
  append({ ...fact, revision: 7n });
  await rejects(chart.refresh(), 'CONFLICTING_REVISION');
  events.pop();
  grant.snapshot = beforeConflict;
  assert.deepEqual((await chart.read()).rows, []);

  // Equivalent normalized spellings agree for a repeated revision.
  append({ ...fact, revision: 8n, amount: '0.5', quantity: 2n });
  assert.deepEqual((await chart.refresh()).rows, [
    { status: 'paid', orders: '1', sales: '0.50', paid: '0.50',
      average: '0.50000000', per_unit: '0.25000000' },
  ]);
  append({
    ...fact, revision: 8n, amount: '0.50', quantity: 2n,
    placed_at: '2026-11-01T12:00:00Z', visible: 'true',
  });
  assert.deepEqual((await chart.refresh()).rows, [
    { status: 'paid', orders: '1', sales: '0.50', paid: '0.50',
      average: '0.50000000', per_unit: '0.25000000' },
  ]);

  chart.close();
  chart.close();
  await rejects(chart.read(), 'EXECUTION_FAILED');
  const reopened = await open();
  assert.deepEqual((await reopened.read()).rows, [
    { status: 'paid', orders: '1', sales: '0.50', paid: '0.50',
      average: '0.50000000', per_unit: '0.25000000' },
  ]);
  assert.equal((await reopened.refresh()).method, 'current');

  const beforeReopenConflict = grant.snapshot;
  append({ ...fact, revision: 8n, amount: '9.99', quantity: 2n });
  await rejects(reopened.refresh(), 'CONFLICTING_REVISION');
  events.pop();
  grant.snapshot = beforeReopenConflict;
  assert.equal((await reopened.read()).method, 'current');
  reopened.clear();
  await rejects(reopened.read(), 'INCOMPLETE_SOURCE');
  assert.equal((await reopened.refresh()).method, 'snapshot');
  assert.deepEqual(loads.full, 2);
});

test('invalid revisions and tombstone payloads never update stored state', async t => {
  const { append, events, grant, open } = await setup(t, [{ ...fact }]);
  const chart = await open();
  await chart.refresh();
  const start = grant.snapshot;
  const deletion = { workspace_id: 'cedar', order_id: fact.order_id, revision: 2n, deleted: true };
  for (const patch of [
    { workspace_id: 'other' }, { order_id: null }, { revision: 2 },
    { deleted: null }, { deleted: true }, { status: undefined }, { status: null },
    { visible: null }, { placed_at: '2026-11-31 00:00:00' },
    { placed_at: '2026-11-01T12:00:00.1234567Z' }, { amount: '0.001' },
    { amount: '100000000000000000000000.00' }, { quantity: '1.0' },
    { quantity: 9007199254740993 },
  ]) {
    append({ ...fact, revision: 2n, ...patch });
    await rejects(chart.refresh(), 'INVALID_SOURCE');
    events.pop();
    grant.snapshot = start;
  }
  for (const bad of [
    { ...deletion, status: 'paid' },
    { ...deletion, order_id: null },
    { ...deletion, revision: 2 },
  ]) {
    append(bad);
    await rejects(chart.refresh(), 'INVALID_SOURCE');
    events.pop();
    grant.snapshot = start;
  }
  append({ ...fact, revision: 50n });
  grant.snapshot = { ...grant.snapshot, cutoff_revision: 49n };
  await rejects(chart.refresh(), 'INVALID_SOURCE');
  events.pop();
  grant.snapshot = start;
  assert.deepEqual((await chart.read()).rows, first);
});

test('gaps, stale change feeds and absent changes fall back to a full snapshot', async t => {
  const { append, grant, loads, open } = await setup(t, [{ ...fact }]);
  const chart = await open();
  await chart.refresh();
  const changes = grant.readChanges;
  for (const patch of [
    { complete: false }, { version: 0 }, { source_id: 'other' }, { workspace_id: 'other' },
    { snapshot_id: 'old' }, { cutoff_revision: 0n }, { position: 1n }, { after: 0n },
    { from_snapshot_id: 'unrelated' }, { row_count: 0n }, { rows: [] },
  ]) {
    append({ ...fact, revision: fact.revision + BigInt(loads.full + loads.changes + 1) });
    grant.readChanges = from => ({ ...changes(from), ...patch });
    assert.equal((await chart.refresh()).method, 'snapshot');
  }
  append({ ...fact, revision: 100n, amount: '1.00' });
  grant.readChanges = () => null;
  assert.equal((await chart.refresh()).method, 'snapshot');
  grant.readChanges = undefined;
  append({ ...fact, revision: 101n, amount: '2.00' });
  const rebuilt = await chart.refresh();
  assert.equal(rebuilt.method, 'snapshot');
  assert.deepEqual(rebuilt.rows, [
    { status: 'paid', orders: '1', sales: '2.00', paid: '2.00',
      average: '2.00000000', per_unit: '2.00000000' },
  ]);
});

test('constraints filter facts by column operators and scope changes rotate the store', async t => {
  const { append, grant, open } = await setup(t, [{ ...fact, amount: '0.10', quantity: 1n }]);
  let permitted = true;
  const chart = await open({ authorize: () => permitted ? grant : null });
  await chart.refresh();

  append({ ...fact, revision: 2n, visible: false, amount: '5.00' });
  assert.deepEqual((await chart.refresh()).rows, []);
  append({ ...fact, revision: 3n, visible: true, amount: '1.25', quantity: 2n });
  assert.deepEqual((await chart.refresh()).rows, [
    { status: 'paid', orders: '1', sales: '1.25', paid: '1.25',
      average: '1.25000000', per_unit: '0.62500000' },
  ]);

  grant.constraints = [
    { column: 'visible', op: 'eq', value: 'true' },
    { column: 'quantity', op: 'gte', value: '2' },
  ];
  await rejects(chart.read(), 'INCOMPLETE_SOURCE');
  assert.equal((await chart.refresh()).method, 'snapshot');
  append({ ...fact, revision: 4n, visible: true, quantity: 1n, amount: '3.00' });
  assert.deepEqual((await chart.refresh()).rows, []);

  append({ workspace_id: 'cedar', order_id: 2n, revision: 1n, status: 'void',
    placed_at: '2026-11-15 00:00:00', amount: null, quantity: 2n, visible: true });
  append({ workspace_id: 'cedar', order_id: 3n, revision: 1n, status: 'void',
    placed_at: '2026-12-01 00:00:00', amount: '9.00', quantity: 2n, visible: true });
  assert.deepEqual((await chart.refresh()).rows, [
    { status: 'void', orders: '1', sales: null, paid: null, average: null, per_unit: null },
  ]);

  permitted = false;
  await rejects(chart.read(), 'ACCESS_DENIED');
  await rejects(chart.refresh(), 'ACCESS_DENIED');
  permitted = true;
  for (const field of ['policy_version', 'principal_id', 'source_id']) {
    grant[field] = 'new-' + field;
    await rejects(chart.read(), 'INCOMPLETE_SOURCE');
    assert.equal((await chart.refresh()).method, 'snapshot');
  }
});

test('verify_every checks incremental output against a full rebuild and catches omissions', async t => {
  const { append, batch, grant, loads, open, filename } = await setup(t, [{ ...fact }]);
  const plain = await open({ verify_every: 0 });
  const verified = await open({ filename: filename + '.verified', verify_every: 1 });
  await plain.refresh();
  const initial = await verified.refresh();
  assert.equal(initial.method, 'snapshot');
  assert.equal(Object.hasOwn(initial, 'verified'), false);

  append({ ...fact, revision: 2n, amount: '0.30', status: 'void', quantity: 3n });
  const plainReport = await plain.refresh();
  assert.equal(plainReport.method, 'incremental');
  assert.equal(Object.hasOwn(plainReport, 'verified'), false);
  const report = await verified.refresh();
  assert.equal(report.method, 'incremental');
  assert.equal(report.verified, true);
  assert.deepEqual(report.rows, second);

  const previous = grant.snapshot;
  append({ ...fact, revision: 3n, amount: '0.40', status: 'paid' });
  const target = grant.snapshot;
  const honest = grant.readChanges;
  grant.readChanges = from => ({
    ...batch([{ ...fact, revision: 1n, position: from.position + 1n }]),
    after: from.position, from_snapshot_id: from.id,
  });
  const omitted = await plain.refresh();
  assert.equal(omitted.method, 'incremental');
  assert.deepEqual(omitted.rows, second);
  await rejects(verified.refresh(), 'INVALID_RESULT');
  await rejects(verified.read(), 'INCOMPLETE_SOURCE');
  grant.snapshot = previous;
  const { verified: _verified, ...unverified } = report;
  assert.deepEqual(await verified.read(), { ...unverified, method: 'current' });
  grant.snapshot = target;
  grant.readChanges = honest;
  const recovered = await verified.refresh();
  assert.equal(recovered.method, 'incremental');
  assert.equal(recovered.verified, true);
  assert.deepEqual(recovered.rows, [
    { status: 'paid', orders: '1', sales: '0.40', paid: '0.40',
      average: '0.40000000', per_unit: '0.40000000' },
  ]);
  await rejects(open({ filename: filename + '.bad', verify_every: -1 }), 'INVALID_REQUEST');
  await rejects(open({ filename: filename + '.bad', verify_every: 1.5 }), 'INVALID_REQUEST');
  assert.ok(loads.full >= 2);
});

test('unsupported metrics, dimensions and buckets fail before authorization', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'akidb-a-metric-validation-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, 'chart.sqlite');
  let calls = 0;
  const authorize = () => { calls++; return null; };
  const invalid = (metrics, group_by, filters, current = model) => rejects(openMetricMaterialization({
    model: current, filename,
    request: { ...common, metrics, group_by, ...(filters ? { filters } : {}) },
    authorize,
  }), 'INVALID_REQUEST');
  for (const metric of ['clients', 'lowest', 'highest']) await invalid([metric], []);
  await invalid(['orders'], ['region']);
  await invalid(['orders'], [], [{ dimension: 'region', op: 'eq', value: 'East' }]);
  for (const metric of ['clients', 'lowest', 'highest', 'paid_share', 'unit_price',
    'month_sales', 'previous_sales']) {
    await invalid([metric], [], undefined, metricModel);
  }
  for (const dimension of ['region', 'week', 'quarter', 'year']) {
    await invalid(['orders'], [dimension], undefined, metricModel);
  }
  assert.equal(calls, 0);
  await assert.rejects(stat(filename), { code: 'ENOENT' });
});

test('top_k limits returned bytes, not stored groups, as analyze does', async t => {
  // Eighty statuses with long names; only the leading one is returned.
  const events = Array.from({ length: 80 }, (_, i) => ({
    ...fact, order_id: BigInt(i + 1), status: 'status-' + 'x'.repeat(40) + String(i).padStart(2, '0'),
    amount: i === 7 ? '9.00' : '0.10',
  }));
  const { grant, open } = await setup(t, events);
  grant.budget = { ...grant.budget, max_bytes: 4096 };
  const chart = await open({
    request: { ...common, metrics: ['sales'], group_by: ['status'], top_k: { metric: 'sales', limit: 1 } },
  });
  const result = await chart.refresh();
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].sales, '9.00');
  assert.equal(result.groups_evaluated, 80);
});
