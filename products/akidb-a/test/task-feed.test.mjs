// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openMetricMaterialization, openTaskFeed } from 'akidb-a';
import { common, model, policy } from './support/catalog.mjs';

const vectors = JSON.parse(await readFile(
  new URL('../../../docs/development/task-envelope-v1-vectors.json', import.meta.url), 'utf8'));

const workspace = 'cedar';
const destination = 'analytics';
const source_id = 'task-source-v1';
const version = model.version;
const observed_at = policy.snapshot.observed_at;
const request = {
  ...common, metrics: ['orders', 'sales', 'paid', 'average', 'per_unit'], group_by: ['status'],
};
const paid = {
  workspace_id: workspace, order_id: 1n, revision: 1n, status: 'paid',
  placed_at: '2026-11-01 12:00:00', amount: '0.10', quantity: 1n, visible: true,
};
const voided = {
  workspace_id: workspace, order_id: 2n, revision: 1n, status: 'void',
  placed_at: '2026-11-15 00:00:00', amount: '0.30', quantity: 3n, visible: true,
};
const extra = {
  workspace_id: workspace, order_id: 3n, revision: 2n, status: 'paid',
  placed_at: '2026-11-20 00:00:00', amount: '0.50', quantity: 1n, visible: true,
};

const decode = payload => {
  const event = JSON.parse(payload);
  return { ...event, revision: BigInt(event.revision) };
};
const encode = event => JSON.stringify(event, (_, value) =>
  typeof value === 'bigint' ? String(value) : value);

function envelopeFor(operation_id, value, overrides = {}) {
  return {
    workspace_id: workspace, task_id: 'task-1', run_id: 'run-1', attempt_id: 'attempt-1',
    operation_id, event_id: 'evt-' + operation_id, sequence: '1', destination,
    payload: typeof value === 'string' ? value : encode(value), ...overrides,
  };
}

async function setup(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'akidb-a-task-feed-'));
  const filename = join(directory, 'feed.sqlite');
  const feeds = [];
  const charts = [];
  t.after(async () => {
    for (const chart of charts) chart.close();
    for (const feed of feeds) feed.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  async function openFeed(options = {}) {
    const feed = await openTaskFeed({
      filename, workspace_id: workspace, destination, source_id, version, decode,
      ...overrides, ...options,
    });
    feeds.push(feed);
    return feed;
  }
  return { directory, filename, openFeed, charts };
}

function feedGrant(feed) {
  const grant = {
    ...policy, dataset: model, source_id, principal_id: 'task-owner', policy_version: 'task-policy',
    constraints: policy.constraints,
    snapshot: null,
    readSnapshot: () => feed.readSnapshot(),
    readChanges: from => feed.readChanges(from),
  };
  function sync() {
    const head = feed.head();
    grant.snapshot = {
      id: head.snapshot_id, observed_at, cutoff_revision: head.cutoff_revision,
      position: head.position, complete: true,
    };
  }
  sync();
  return { grant, sync };
}

function directGrant(events, prefix) {
  function head() {
    const position = BigInt(events.length);
    const cutoff_revision = events.reduce((max, event) =>
      event.revision > max ? event.revision : max, 0n);
    return { id: prefix + position, position, cutoff_revision };
  }
  function batch(rows) {
    const current = head();
    return {
      version: model.version, complete: true, source_id, workspace_id: workspace,
      snapshot_id: current.id, cutoff_revision: current.cutoff_revision,
      position: current.position, row_count: current.position, rows,
    };
  }
  const grant = {
    ...policy, dataset: model, source_id, principal_id: 'task-owner', policy_version: 'task-policy',
    constraints: policy.constraints,
    snapshot: null,
    readSnapshot() { return batch(events); },
    readChanges(from) {
      const current = head();
      if (from.position > current.position || from.id !== prefix + from.position) return null;
      const rows = events.slice(Number(from.position)).map((event, i) =>
        ({ ...event, position: from.position + BigInt(i + 1) }));
      return {
        ...batch(rows), row_count: BigInt(rows.length),
        after: from.position, from_snapshot_id: from.id,
      };
    },
  };
  function sync() {
    const current = head();
    grant.snapshot = {
      id: current.id, observed_at, cutoff_revision: current.cutoff_revision,
      position: current.position, complete: true,
    };
  }
  sync();
  return { grant, sync };
}

test('envelope digests reproduce every v1 vector', async t => {
  const { openFeed } = await setup(t);
  const feed = await openFeed({ workspace_id: 'ws', destination: 'retrieval' });
  for (const vector of vectors.vectors) {
    assert.deepEqual(feed.envelopeDigests(vector.envelope), {
      payload_sha256: vector.payload_sha256,
      envelope_sha256: vector.envelope_sha256,
      document_id: vector.document_id,
    });
  }
});

test('delivery is idempotent, reports conflicts, rejects decode failures and reopens', async t => {
  const { openFeed } = await setup(t);
  let feed = await openFeed();
  const prefix = feed.head().snapshot_id.slice(0, -1);
  assert.match(prefix, /^task-feed-[0-9a-f-]{36}-$/);
  const sid = position => prefix + position;
  assert.deepEqual(feed.head(), { position: 0n, cutoff_revision: 0n, snapshot_id: sid(0) });
  assert.deepEqual(feed.lookup('op-1'), { status: 'absent' });

  const first = envelopeFor('op-1', { workspace_id: workspace, fact: 'one', revision: 2n });
  const digests = feed.envelopeDigests(first);
  assert.deepEqual(feed.deliver(first), {
    outcome: 'delivered', position: 1n, envelope_sha256: digests.envelope_sha256,
  });
  assert.deepEqual(feed.lookup('op-1'), { status: 'delivered', position: 1n });
  assert.deepEqual(feed.lookup('op-1', digests.envelope_sha256),
    { status: 'delivered', position: 1n });
  assert.deepEqual(feed.lookup('op-1', '0'.repeat(64)), { status: 'conflict', position: 1n });

  // A retry by another attempt keeps the same effect and appends nothing.
  const retry = { ...first, attempt_id: 'attempt-2' };
  assert.equal(feed.envelopeDigests(retry).envelope_sha256, digests.envelope_sha256);
  assert.deepEqual(feed.deliver(retry), { outcome: 'delivered', position: 1n });
  assert.deepEqual(feed.head(), { position: 1n, cutoff_revision: 2n, snapshot_id: sid(1) });

  // A different payload for the same operation is a conflict and appends nothing.
  const changed = envelopeFor('op-1', { workspace_id: workspace, fact: 'two', revision: 3n });
  assert.deepEqual(feed.deliver(changed), { outcome: 'conflict', position: 1n });
  assert.deepEqual(feed.lookup('op-1', feed.envelopeDigests(changed).envelope_sha256),
    { status: 'conflict', position: 1n });
  assert.equal(feed.head().position, 1n);

  // A decode failure stores nothing.
  assert.throws(() => feed.deliver(envelopeFor('op-2', '{not json')),
    { name: 'AnalysisError', code: 'INVALID_SOURCE' });
  assert.deepEqual(feed.lookup('op-2'), { status: 'absent' });
  assert.equal(feed.head().position, 1n);

  const valid = envelopeFor('op-2', { workspace_id: workspace, fact: 'valid', revision: 4n });
  assert.equal(feed.deliver(valid).position, 2n);
  const snapshot = feed.readSnapshot();
  assert.deepEqual(snapshot, {
    version, complete: true, source_id, workspace_id: workspace,
    snapshot_id: sid(2), cutoff_revision: 4n, position: 2n, row_count: 2n,
    rows: [
      { workspace_id: workspace, fact: 'one', revision: 2n, position: 1n },
      { workspace_id: workspace, fact: 'valid', revision: 4n, position: 2n },
    ],
  });
  assert.equal(Object.hasOwn(snapshot, 'after'), false);
  assert.equal(Object.hasOwn(snapshot, 'from_snapshot_id'), false);

  const delta = feed.readChanges({ id: sid(1), position: 1n, cutoff_revision: 2n, observed_at });
  assert.deepEqual(delta, {
    version, complete: true, source_id, workspace_id: workspace,
    snapshot_id: sid(2), cutoff_revision: 4n, position: 2n, row_count: 1n,
    after: 1n, from_snapshot_id: sid(1),
    rows: [{ workspace_id: workspace, fact: 'valid', revision: 4n, position: 2n }],
  });
  const empty = feed.readChanges({ id: sid(2), position: 2n });
  assert.equal(empty.row_count, 0n);
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.after, 2n);
  assert.equal(empty.from_snapshot_id, sid(2));
  for (const bad of [
    null, undefined, {}, { id: 'task-feed-1', position: 1 }, { id: 'other', position: 1n },
    { id: sid(3), position: 3n }, { id: sid(-1), position: -1n },
    // An offset from another file at the same position.
    { id: 'task-feed-2', position: 2n }, { id: 'task-feed-00000000-0000-0000-0000-000000000000-2', position: 2n },
  ]) assert.equal(feed.readChanges(bad), null);

  feed.close();
  feed.close();
  assert.throws(() => feed.head(), { name: 'AnalysisError', code: 'EXECUTION_FAILED' });
  feed = await openFeed();
  assert.deepEqual(feed.head(), { position: 2n, cutoff_revision: 4n, snapshot_id: sid(2) });
  assert.deepEqual(feed.lookup('op-1', digests.envelope_sha256),
    { status: 'delivered', position: 1n });
  assert.deepEqual(feed.readSnapshot().rows, snapshot.rows);
  assert.deepEqual(feed.deliver(first), { outcome: 'delivered', position: 1n });

  // The file stays bound to the workspace, destination and source it was
  // created for, so another feed cannot mix rows into it.
  for (const other of [
    { workspace_id: 'other_workspace' }, { destination: 'other_destination' },
    { source_id: 'other_source' },
  ]) {
    await assert.rejects(openFeed(other), { name: 'AnalysisError', code: 'INVALID_REQUEST' });
  }
  assert.deepEqual(feed.head(), { position: 2n, cutoff_revision: 4n, snapshot_id: sid(2) });
});

test('deliver validates envelope fields, sequence and feed scope', async t => {
  const { openFeed } = await setup(t);
  const feed = await openFeed();
  const valid = envelopeFor('op-1', { workspace_id: workspace, revision: 1n });
  const { task_id: _task, ...missingTask } = valid;
  for (const bad of [
    null, undefined, [], 'text', missingTask,
    { ...valid, payload: undefined }, { ...valid, task_id: 1 }, { ...valid, run_id: null },
    { ...valid, attempt_id: 1n }, { ...valid, operation_id: 2 }, { ...valid, event_id: false },
    { ...valid, sequence: 1 }, { ...valid, sequence: '01' }, { ...valid, sequence: '+1' },
    { ...valid, sequence: '-1' }, { ...valid, sequence: '' }, { ...valid, sequence: '1.0' },
    { ...valid, sequence: ' 1' }, { ...valid, payload: '\uD800' },
    { ...valid, workspace_id: 'other' }, { ...valid, destination: 'other' },
    { ...valid, task_id: '' }, { ...valid, operation_id: '' }, { ...valid, event_id: '' },
  ]) {
    assert.throws(() => feed.deliver(bad), { name: 'AnalysisError', code: 'INVALID_REQUEST' });
  }
  // The decoded event must belong to the feed's workspace.
  assert.throws(() => feed.deliver(envelopeFor('op-foreign', { workspace_id: 'other', revision: 1n })),
    { name: 'AnalysisError', code: 'INVALID_SOURCE' });
  assert.equal(feed.head().position, 0n);
  assert.deepEqual(feed.lookup('op-1'), { status: 'absent' });

  for (const sequence of ['0', '1', '9007199254740993']) {
    const current = { ...valid, operation_id: 'seq-' + sequence, sequence };
    assert.equal(feed.deliver(current).outcome, 'delivered');
  }
  // run_id and attempt_id may be empty, as in the shared vectors.
  assert.equal(feed.deliver({ ...valid, run_id: '', attempt_id: '' }).outcome, 'delivered');
  assert.equal(feed.head().position, 4n);
});

test('a stored row for another workspace fails reads closed', async t => {
  const { filename, openFeed } = await setup(t);
  let feed = await openFeed();
  feed.deliver(envelopeFor('op-1', { workspace_id: workspace, revision: 1n }));
  feed.close();
  const { DatabaseSync } = await import('node:sqlite');
  const raw = new DatabaseSync(filename);
  const row = raw.prepare('SELECT * FROM delivery').get();
  raw.prepare('UPDATE delivery SET payload = ?').run(
    row.payload.replace(JSON.stringify(workspace), JSON.stringify('other')));
  raw.close();
  feed = await openFeed();
  assert.throws(() => feed.readSnapshot(), { name: 'AnalysisError', code: 'INVALID_SOURCE' });
});

test('an offset from a rebuilt feed file falls back to a snapshot', async t => {
  const { filename, openFeed } = await setup(t);
  let feed = await openFeed();
  feed.deliver(envelopeFor('op-1', { workspace_id: workspace, revision: 1n }));
  const old = feed.head();
  feed.close();
  await rm(filename);
  feed = await openFeed();
  feed.deliver(envelopeFor('op-other', { workspace_id: workspace, revision: 1n }));
  const current = feed.head();
  assert.equal(current.position, old.position);
  assert.notEqual(current.snapshot_id, old.snapshot_id);
  assert.equal(feed.readChanges({ id: old.snapshot_id, position: old.position }), null);
  assert.equal(feed.readChanges({ id: current.snapshot_id, position: current.position }).row_count, 0n);
});

test('a materialization consumes delivered task events idempotently and incrementally', async t => {
  const { directory, openFeed, charts } = await setup(t);
  const feed = await openFeed();
  const first = envelopeFor('op-1', paid);
  assert.equal(feed.deliver(first).outcome, 'delivered');
  assert.deepEqual(feed.deliver(first), { outcome: 'delivered', position: 1n });
  const conflict = envelopeFor('op-1', { ...paid, amount: '9.99' });
  assert.deepEqual(feed.deliver(conflict), { outcome: 'conflict', position: 1n });
  assert.equal(feed.head().position, 1n);
  assert.equal(feed.deliver(envelopeFor('op-2', voided)).position, 2n);

  const fromFeed = feedGrant(feed);
  const chart = await openMetricMaterialization({
    model, request, filename: join(directory, 'chart.sqlite'), authorize: () => fromFeed.grant,
  });
  charts.push(chart);
  const result = await chart.refresh();
  assert.equal(result.method, 'snapshot');

  const directEvents = [paid, voided];
  const direct = directGrant(directEvents, feed.head().snapshot_id.replace(/[0-9]+$/, ''));
  const reference = await openMetricMaterialization({
    model, request, filename: join(directory, 'reference.sqlite'), authorize: () => direct.grant,
  });
  charts.push(reference);
  const expected = await reference.refresh();
  assert.equal(expected.method, 'snapshot');
  assert.deepEqual(result, expected);
  assert.deepEqual(result.rows, [
    { status: 'paid', orders: '1', sales: '0.10', paid: '0.10',
      average: '0.10000000', per_unit: '0.10000000' },
    { status: 'void', orders: '1', sales: '0.30', paid: null,
      average: '0.30000000', per_unit: '0.10000000' },
  ]);

  assert.equal(feed.deliver(envelopeFor('op-3', extra)).position, 3n);
  fromFeed.sync();
  directEvents.push(extra);
  direct.sync();
  const incremental = await chart.refresh();
  const referenceIncremental = await reference.refresh();
  assert.equal(incremental.method, 'incremental');
  assert.equal(referenceIncremental.method, 'incremental');
  assert.deepEqual(incremental, referenceIncremental);
  assert.deepEqual(incremental.rows, [
    { status: 'paid', orders: '2', sales: '0.60', paid: '0.60',
      average: '0.30000000', per_unit: '0.30000000' },
    { status: 'void', orders: '1', sales: '0.30', paid: null,
      average: '0.30000000', per_unit: '0.10000000' },
  ]);
});

test('a rebuilt feed forces a full rebuild and a revoked grant stops refresh', async t => {
  const { directory, filename, openFeed, charts } = await setup(t);
  let feed = await openFeed();
  feed.deliver(envelopeFor('op-1', paid));
  let fromFeed = feedGrant(feed);
  let permitted = true;
  const chart = await openMetricMaterialization({
    model, request, filename: join(directory, 'chart.sqlite'),
    authorize: () => permitted ? fromFeed.grant : null,
  });
  charts.push(chart);
  assert.equal((await chart.refresh()).method, 'snapshot');

  // A rebuilt feed file that lost a published event fails closed.
  feed.close();
  await rm(filename);
  feed = await openFeed();
  feed.deliver(envelopeFor('op-other', voided));
  fromFeed = feedGrant(feed);
  await assert.rejects(chart.refresh(), { name: 'AnalysisError', code: 'INCOMPLETE_SOURCE' });

  // A rebuilt file that redelivered the same events has a new nonce, so the
  // stored offset is unknown and refresh rebuilds from a full snapshot.
  feed.close();
  await rm(filename);
  feed = await openFeed();
  feed.deliver(envelopeFor('op-1', paid));
  feed.deliver(envelopeFor('op-other', voided));
  fromFeed = feedGrant(feed);
  const rebuilt = await chart.refresh();
  assert.equal(rebuilt.method, 'snapshot');
  assert.deepEqual(rebuilt.rows.map(row => row.status), ['paid', 'void']);

  // Revoking the grant stops the materialization at its authorization
  // boundary; deliveries to the feed are unaffected.
  permitted = false;
  await assert.rejects(chart.refresh(), { name: 'AnalysisError', code: 'ACCESS_DENIED' });
  await assert.rejects(chart.read(), { name: 'AnalysisError', code: 'ACCESS_DENIED' });
  assert.equal(feed.deliver(envelopeFor('op-3', extra)).outcome, 'delivered');
  permitted = true;
  fromFeed.sync();
  assert.equal((await chart.refresh()).method, 'incremental');
});
