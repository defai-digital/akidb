// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { link, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { openRunMaterialization } from 'akidb-a';
import { host, request, snapshot } from './support/runs.mjs';

const event = {
  workspace_id: 'cedar', run_id: 'private-run', revision: 1n, agent_id: 'private-agent',
  model_id: 'A', completed_at: '2026-11-01 00:00:00', outcome: 'succeeded',
};
const corrected = { ...event, revision: 3n, model_id: 'B', outcome: 'failed' };
const deletion = { workspace_id: 'cedar', run_id: event.run_id, revision: 5n, deleted: true };
const first = [{ model_id: 'A', success_rate: '1.00000000', run_count: '1' }];
const second = [{ model_id: 'B', success_rate: '0.00000000', run_count: '1' }];
const rejects = (value, code) => assert.rejects(value, { name: 'AnalysisError', code, message: code });

function source() {
  const events = [];
  const loads = { full: 0, changes: 0 };
  function batch(rows) {
    const { id, cutoff_revision, position } = grant.snapshot;
    return {
      version: 1, complete: true, source_id: grant.source_id, workspace_id: grant.workspace_id,
      snapshot_id: id, cutoff_revision, position, row_count: BigInt(rows.length), rows,
    };
  }
  const grant = {
    ...host().authorize(), source_id: 'private-stream', principal_id: 'private-owner', policy_version: 'private-policy',
    readSnapshot() {
      loads.full++;
      return batch(events);
    },
    readChanges(from) {
      loads.changes++;
      const rows = events.slice(Number(from.position))
        .map((row, i) => ({ ...row, position: from.position + BigInt(i + 1) }));
      return { ...batch(rows), after: from.position, from_snapshot_id: from.id };
    },
  };
  function append(...rows) {
    events.push(...rows);
    grant.snapshot = { ...snapshot, id: 'v' + events.length, position: BigInt(events.length) };
  }
  append(event);
  return { append, batch, grant, loads, events };
}

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'akidb-a-refresh-'));
  const filename = join(directory, 'chart.sqlite');
  const feed = source();
  const charts = [];
  t.after(async () => {
    for (const chart of charts) chart.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  async function open(options) {
    const chart = await openRunMaterialization({ request, filename, authorize: () => feed.grant, ...options });
    charts.push(chart);
    return chart;
  }
  return { ...feed, open, filename };
}

test('latest eligible contribution is replaced, removed and restored without replaying the full source', async t => {
  const { append, loads, open, filename } = await setup(t);
  const chart = await open();
  await rejects(chart.read(), 'INCOMPLETE_SOURCE');
  const initial = await chart.refresh();
  assert.equal(initial.method, 'snapshot');
  assert.deepEqual(initial.rows, first);
  assert.deepEqual(initial.metric_versions, { success_rate: 1, run_count: 1 });
  assert.doesNotMatch(JSON.stringify(initial), /private-|cedar/);
  assert.doesNotMatch((await readFile(filename)).toString(), /private-|cedar/);
  initial.rows[0].run_count = '99';
  assert.deepEqual((await chart.read()).rows, first);

  for (const [delivery, expected] of [
    [{ ...event, completed_at: '2026-11-01T00:00:00.000000Z' }, first],
    [corrected, second],
    [{ ...event, revision: 2n }, second],
    [{ ...event, revision: 4n, completed_at: '2026-12-01T00:00:00Z' }, []],
    [deletion, []], [deletion, []], [corrected, []],
    [{ ...event, revision: 6n }, first],
    [{ ...event, revision: 7n, outcome: 'running', completed_at: null }, []],
    [{ ...corrected, revision: 8n }, second],
  ]) {
    append(delivery);
    await rejects(chart.read(), 'INCOMPLETE_SOURCE');
    const report = await chart.refresh();
    assert.equal(report.method, 'incremental');
    assert.deepEqual(report.rows, expected);
    assert.deepEqual(await chart.refresh(), { ...report, method: 'current' });
  }
  assert.deepEqual(loads, { full: 1, changes: 10 });
  chart.close();
  chart.close();
  await rejects(chart.read(), 'EXECUTION_FAILED');
  const reopened = await open();
  assert.deepEqual((await reopened.read()).rows, second);
  reopened.clear();
  await rejects(reopened.read(), 'INCOMPLETE_SOURCE');
  assert.equal((await reopened.refresh()).method, 'snapshot');
});

test('conflicts include superseded, out-of-period and deleted revisions after restart', async t => {
  const { append, open, grant, events } = await setup(t);
  const outside = { ...corrected, completed_at: '2026-12-01T00:00:00Z' };
  append(outside, deletion);
  const chart = await open();
  const original = await chart.refresh();
  chart.close();
  const reopened = await open();
  const start = grant.snapshot;
  for (const delivery of [
    { ...event, agent_id: null }, { ...outside, model_id: 'X' }, { ...event, revision: deletion.revision },
  ]) {
    append({ ...event, revision: 6n }, delivery);
    await rejects(reopened.refresh(), 'CONFLICTING_REVISION');
    events.splice(-2);
    grant.snapshot = start;
    assert.deepEqual(await reopened.read(), { ...original, method: 'current' });
  }
  append({ ...event, revision: 6n });
  assert.deepEqual((await reopened.refresh()).rows, first);
});

test('a fallback snapshot cannot rewrite or drop committed revisions after reopen', async t => {
  const { append, events, grant, open } = await setup(t);
  const live = { ...event, run_id: 'live' };
  append(live, corrected, deletion);
  const chart = await open();
  const original = await chart.refresh();
  const previous = grant.snapshot;
  chart.close();

  const reopened = await open();
  grant.readChanges = () => null;
  const another = { ...corrected, run_id: 'another' };
  append(another);
  const target = grant.snapshot;
  for (const [index, substitute, code] of [
    [1, { ...live, outcome: 'failed' }, 'CONFLICTING_REVISION'],
    [0, { ...event, model_id: 'changed' }, 'CONFLICTING_REVISION'],
    [3, { ...event, revision: deletion.revision }, 'CONFLICTING_REVISION'],
    [2, another, 'INCOMPLETE_SOURCE'],
    [3, another, 'INCOMPLETE_SOURCE'],
  ]) {
    // A duplicate can mask a missing revision even with a matching row count.
    const saved = events[index];
    events[index] = substitute;
    await rejects(reopened.refresh(), code);
    events[index] = saved;
    grant.snapshot = previous;
    assert.deepEqual(await reopened.read(), { ...original, method: 'current' });
    grant.snapshot = target;
  }
  events.reverse();
  const rebuilt = await reopened.refresh();
  assert.equal(rebuilt.method, 'snapshot');
  assert.deepEqual(rebuilt.rows, [...first, ...second]);

  // A replacement stream has its own revision history and position.
  grant.source_id = 'replacement';
  events.length = 0;
  append(event);
  assert.deepEqual((await reopened.refresh()).rows, first);
});

test('gaps, stale lineage, incomplete pages and absent change feeds trigger a verified rebuild', async t => {
  const { append, grant, open, loads } = await setup(t);
  const chart = await open();
  const changes = grant.readChanges;
  await chart.refresh();
  for (const patch of [
    { complete: false }, { version: 2 }, { source_id: 'other' }, { workspace_id: 'other' },
    { snapshot_id: 'old' }, { cutoff_revision: 0n }, { position: 1n }, { after: 0n },
    { from_snapshot_id: 'unrelated' }, { row_count: 0n }, { rows: [] },
  ]) {
    append(event);
    grant.readChanges = from => ({ ...changes(from), ...patch });
    assert.equal((await chart.refresh()).method, 'snapshot');
  }
  append(corrected, deletion);
  grant.readChanges = from => {
    const batch = changes(from);
    // A spurious first change must not survive fallback after a later gap.
    const rows = (async function* () {
      yield [{ ...batch.rows[0], run_id: 'unrelated' }];
      yield [{ ...batch.rows[1], position: batch.position + 1n }];
    })();
    return { ...batch, rows };
  };
  const rebuilt = await chart.refresh();
  assert.equal(rebuilt.method, 'snapshot');
  assert.deepEqual(rebuilt.rows, []);
  grant.readChanges = undefined;
  append({ ...event, revision: 6n });
  assert.equal((await chart.refresh()).method, 'snapshot');
  assert.equal(loads.full, 14);
});

test('reject stale positions and incomplete replacements, retain the last successful snapshot', async t => {
  const { append, grant, open } = await setup(t);
  const chart = await open();
  await chart.refresh();
  const original = grant.snapshot;
  for (const override of [
    { id: 'old', position: 0n }, { id: 'old', cutoff_revision: 1n }, { position: 2n },
    { cutoff_revision: 9n }, { position: 1 }, { position: -1n },
  ]) {
    grant.snapshot = { ...original, ...override };
    await rejects(chart.refresh(), 'INVALID_SOURCE');
  }
  append(corrected);
  const target = grant.snapshot;
  grant.readChanges = () => null;
  const load = grant.readSnapshot;
  for (const patch of [
    { complete: false }, { source_id: 'other' }, { workspace_id: 'other' }, { version: 0 },
    { row_count: 1n }, { row_count: 3n }, { after: 0n }, { rows: [event] },
  ]) {
    grant.readSnapshot = () => ({ ...load(), ...patch });
    await rejects(chart.refresh(), 'INCOMPLETE_SOURCE');
  }
  // Fail after the rebuild has staged a valid page but before it can
  // compare histories. The same handle must be able to start over.
  grant.readSnapshot = () => ({
    ...load(),
    rows: (async function* () {
      yield [event];
      throw new Error('interrupted source');
    })(),
  });
  await rejects(chart.refresh(), 'EXECUTION_FAILED');
  grant.snapshot = original;
  assert.deepEqual((await chart.read()).rows, first);
  grant.snapshot = target;
  grant.readSnapshot = load;
  assert.deepEqual((await chart.refresh()).rows, second);
  grant.snapshot = { ...target, id: 'replacement' };
  assert.equal((await chart.refresh()).method, 'snapshot');
});

test('release an incomplete async cursor before starting a replacement snapshot', async t => {
  const { append, grant, open } = await setup(t);
  const chart = await open();
  await chart.refresh();
  const changes = grant.readChanges;
  const full = grant.readSnapshot;
  append(corrected);
  let busy = false;
  grant.readChanges = from => ({
    ...changes(from),
    rows: (async function* () {
      busy = true;
      try {
        yield [{ ...corrected, position: 3n }];
      } finally {
        await setImmediate();
        busy = false;
      }
    })(),
  });
  grant.readSnapshot = () => {
    assert.equal(busy, false);
    return full();
  };
  const result = await chart.refresh();
  assert.equal(result.method, 'snapshot');
  assert.deepEqual(result.rows, second);
});

test('cancelling a blocked cursor releases the writer before the source finishes cleanup', async t => {
  for (const phase of ['next', 'return']) {
    const { append, grant, open } = await setup(t);
    const chart = await open();
    await chart.refresh();
    append(corrected, deletion);
    const peer = source();
    peer.append(corrected, deletion);
    const writer = await open({ authorize: () => peer.grant });
    const release = Promise.withResolvers();
    let busy = false;
    const block = () => { busy = true; return release.promise; };
    const changes = grant.readChanges;
    grant.readChanges = from => {
      const batch = changes(from);
      const rows = (async function* () {
        try {
          yield [batch.rows[0]];
          if (phase === 'next') await block();
          yield [{ ...batch.rows[1], position: 4n }]; // A gap calls return() before fallback.
        } finally {
          if (phase === 'return') await block();
          busy = false;
          throw new Error('late cursor cleanup failure');
        }
      })();
      return { ...batch, rows };
    };
    const controller = new AbortController();
    const pending = chart.refresh(controller.signal).then(result => result.method, error => error.code);
    try {
      await setImmediate();
      assert.equal(busy, true, phase);
      controller.abort();
      assert.equal(await Promise.race([pending, setImmediate('blocked')]), 'CANCELLED', phase);
      assert.deepEqual((await writer.refresh()).rows, []);
      assert.equal(busy, true);
      chart.close();
    } finally {
      controller.abort();
      release.resolve();
      await setImmediate();
    }
    assert.equal(busy, false);
    assert.deepEqual((await writer.read()).rows, []);
  }
});

test('only valid, in-scope typed revisions can update counts', async t => {
  const { append, events, open } = await setup(t);
  const chart = await open();
  await chart.refresh();
  append(corrected);
  for (const patch of [
    { workspace_id: 'CEDAR' }, { run_id: '' }, { run_id: '\ud800' }, { agent_id: undefined },
    { revision: 9n }, { revision: 2 }, { revision: -1n }, { deleted: true }, { deleted: null },
    { completed_at: null }, { completed_at: '2026-11-31 00:00:00' },
    { completed_at: '2026-11-01T00:00:00.1234567Z' }, { completed_at: '2026-11-01 24:00:00' },
  ]) {
    events[1] = { ...corrected, ...patch };
    await rejects(chart.refresh(), 'INVALID_SOURCE');
  }
  events[1] = corrected;
  assert.deepEqual((await chart.refresh()).rows, second);
});

test('policy, principal, source, workspace and chart changes never serve the previous result', async t => {
  const { grant, open, events } = await setup(t);
  let permitted = true;
  const chart = await open({ authorize: () => permitted ? grant : null });
  await chart.refresh();
  permitted = false;
  await rejects(chart.refresh(), 'ACCESS_DENIED');
  await rejects(chart.read(), 'ACCESS_DENIED');
  permitted = true;
  for (const field of ['policy_version', 'principal_id', 'source_id', 'workspace_id']) {
    grant[field] = '';
    await rejects(chart.read(), 'ACCESS_DENIED');
    grant[field] = 'new-' + field;
    events[0] = { ...event, workspace_id: grant.workspace_id, model_id: field };
    await rejects(chart.read(), 'INCOMPLETE_SOURCE');
    const report = await chart.refresh();
    assert.equal(report.method, 'snapshot');
    assert.equal(report.rows[0].model_id, field);
  }
  const other = await open({ request: { ...request, metrics: ['run_count'], group_by: [] } });
  await rejects(other.read(), 'INCOMPLETE_SOURCE');
  assert.deepEqual((await other.refresh()).rows, [{ run_count: '1' }]);
  await rejects(chart.read(), 'INCOMPLETE_SOURCE');
  grant.metrics = ['run_count'];
  await rejects(chart.refresh(), 'ACCESS_DENIED');
});

test('reauthorize before publication, including pinning the source and enforcing tightened limits', async t => {
  const { grant, append, open } = await setup(t);
  let confirm;
  let calls = 0;
  const chart = await open({
    authorize(plan, signal, operation) {
      assert.ok(Object.isFrozen(plan) && Object.isFrozen(plan.group_by));
      if (operation === 'refresh' && ++calls % 2 === 0) return confirm;
      return grant;
    },
  });
  confirm = grant;
  await chart.refresh();
  const original = grant.snapshot;
  append(corrected);
  for (const [change, code] of [
    [null, 'ACCESS_DENIED'], [{ policy_version: 'changed' }, 'ACCESS_DENIED'],
    [{ snapshot: original }, 'INCOMPLETE_SOURCE'],
    [{ budget: { ...grant.budget, max_bytes: 10 } }, 'LIMIT_EXCEEDED'],
  ]) {
    confirm = change && { ...grant, ...change };
    await rejects(chart.refresh(), code);
    await rejects(chart.read(), 'INCOMPLETE_SOURCE');
  }
  grant.snapshot = original;
  assert.deepEqual((await chart.read()).rows, first);
});

test('protect row, byte, event and file limits and roll back partially applied replacements', async t => {
  const { grant, open, append } = await setup(t);
  const chart = await open({
    request: { ...request, budget: { ...request.budget, max_rows: 1 } }, max_storage_bytes: 65_536,
  });
  await chart.refresh();
  const original = grant.snapshot;
  grant.budget.max_bytes = 20;
  await rejects(chart.read(), 'LIMIT_EXCEEDED');
  grant.budget.max_bytes = 65_536;
  append({ ...event, run_id: 'second', model_id: 'B' });
  await rejects(chart.refresh(), 'LIMIT_EXCEEDED');
  append(...Array.from({ length: 500 }, (_, i) => ({ ...event, run_id: 'x' + i })));
  await rejects(chart.refresh(), 'LIMIT_EXCEEDED');
  await rejects((await open({ max_events: 2 })).refresh(), 'LIMIT_EXCEEDED');
  grant.snapshot = original;
  assert.deepEqual((await chart.read()).rows, first);
});

test('earlier abort listeners cannot hide cancellation or keep a refresh pending', async t => {
  for (const side of ['caller', 'source']) {
    const { grant, open } = await setup(t);
    const controller = new AbortController();
    const intercept = signal =>
      signal.addEventListener('abort', event => event.stopImmediatePropagation(), { once: true });
    if (side === 'caller') intercept(controller.signal);
    const chart = await open({
      authorize(plan, signal) {
        if (side === 'source') intercept(signal);
        return grant;
      },
    });
    const full = grant.readSnapshot();
    const delayed = Promise.withResolvers();
    grant.readSnapshot = () => {
      controller.abort();
      return side === 'caller' ? full : delayed.promise;
    };
    const pending = chart.refresh(controller.signal).then(result => result.method, error => error.code);
    const status = await Promise.race([pending, setImmediate('blocked')]);
    delayed.resolve(full);
    await pending;
    assert.equal(status, 'CANCELLED', side);
    await rejects(chart.read(), 'INCOMPLETE_SOURCE');
    grant.readSnapshot = () => full;
    const retry = new AbortController();
    assert.deepEqual((await chart.refresh(retry.signal)).rows, first);
    assert.equal(getEventListeners(retry.signal, 'abort').length, 0);
  }
});

test('cancellation, timeout, busy ownership and source errors release locks and expose no private error', async t => {
  const { grant, append, open } = await setup(t);
  const chart = await open();
  await rejects(chart.refresh(AbortSignal.abort()), 'CANCELLED');
  await chart.refresh();
  const contender = await open();
  append(corrected, deletion);
  const entered = Promise.withResolvers();
  const cancel = new AbortController();
  const changes = grant.readChanges;
  grant.readChanges = (from, signal) => {
    const batch = changes(from);
    const rows = (async function* () {
      yield [batch.rows[0]];
      entered.resolve(signal);
      await new Promise(() => {});
    })();
    return { ...batch, rows };
  };
  const pending = chart.refresh(cancel.signal);
  const signal = await entered.promise;
  await rejects(chart.read(), 'OWNER_BUSY');
  await rejects(contender.refresh(), 'OWNER_BUSY');
  assert.throws(() => chart.clear(), { code: 'OWNER_BUSY' });
  assert.throws(() => contender.clear(), { code: 'OWNER_BUSY' });
  cancel.abort(new Error('private'));
  await rejects(pending, 'CANCELLED');
  assert.equal(signal.aborted, true);
  const fast = await open({ request: { ...request, budget: { ...request.budget, timeout_ms: 40 } } });
  await rejects(fast.refresh(), 'TIMEOUT');
  grant.readChanges = () => { throw new Error('private details'); };
  await rejects(contender.refresh(), 'EXECUTION_FAILED');
  grant.readChanges = changes;
  assert.deepEqual((await contender.refresh()).rows, []);
});

test('reject unrelated files and detect changes to a published aggregate before reading or updating', async t => {
  const { grant, open, filename } = await setup(t);
  const foreign = filename + '.other';
  const unrelated = new DatabaseSync(foreign);
  unrelated.exec('CREATE TABLE unrelated (x TEXT)');
  unrelated.close();
  const before = await readFile(foreign);
  await rejects(open({ filename: foreign }), 'INVALID_SOURCE');
  assert.deepEqual(await readFile(foreign), before);
  await rejects(open({ filename: 'relative.sqlite' }), 'INVALID_REQUEST');
  const empty = filename + '.empty';
  await writeFile(empty, '');
  await rejects(open({ filename: empty }), 'INVALID_SOURCE');
  assert.equal((await stat(empty)).size, 0);
  const chart = await open();
  await chart.refresh();
  chart.close();
  const alias = filename + '.alias';
  await link(filename, alias);
  await rejects(open(), 'INVALID_SOURCE');
  assert.equal((await stat(alias)).nlink, 2);
  await rm(alias);
  const raw = new DatabaseSync(filename);
  raw.exec('UPDATE counts SET runs=2');
  raw.close();
  const reopened = await open();
  await rejects(reopened.read(), 'INVALID_RESULT');
  grant.snapshot = { ...grant.snapshot, id: 'next' };
  await rejects(reopened.refresh(), 'INVALID_RESULT');
  reopened.clear();
  assert.deepEqual((await reopened.refresh()).rows, first);
});

test('an interrupted first open cannot strand an empty store or replace an existing file', async t => {
  const { open, filename } = await setup(t);
  for (const point of ['schema', 'before-link', 'after-link', 'collision']) {
    const path = filename + '.' + point;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { DatabaseSync } from 'node:sqlite';
      import { openRunMaterialization } from ${JSON.stringify(new URL('../index.mjs', import.meta.url).href)};
      import { request } from ${JSON.stringify(new URL('./support/runs.mjs', import.meta.url).href)};
      const [filename, point] = process.argv.slice(1);
      const exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function (sql) {
        if (point === 'schema' && sql.includes('CREATE TABLE')) process.exit(41);
        return exec.call(this, sql);
      };
      const link = fs.linkSync;
      fs.linkSync = (temporary, final) => {
        if (point === 'before-link') process.exit(41);
        if (point === 'collision') fs.writeFileSync(final, 'unrelated', { flag: 'wx' });
        link(temporary, final);
        process.exit(41);
      };
      syncBuiltinESMExports();
      try {
        await openRunMaterialization({ filename, request, authorize: () => null });
      } catch (error) {
        if (point === 'collision' && error.code === 'INVALID_RESULT') process.exit(41);
        throw error;
      }
    `, path, point], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(child.status, 41, child.stderr);
    if (point === 'collision') {
      assert.equal(await readFile(path, 'utf8'), 'unrelated');
      continue;
    }
    if (point === 'after-link') assert.equal((await stat(path)).nlink, 2);
    else await assert.rejects(stat(path), { code: 'ENOENT' });
    const chart = await open({ filename: path });
    assert.equal((await stat(path)).nlink, 1);
    assert.deepEqual((await chart.refresh()).rows, first);
    chart.close();
  }
});

test('process exit before commit and lost acknowledgement after commit both recover on reopen', async t => {
  const { grant, open, filename, append, loads } = await setup(t);
  const chart = await open();
  await chart.refresh();
  chart.close();
  // Exit without closing the handle. The first child stops after staging
  // its correction. The second stops before the caller can record success.
  function interrupt(staged) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { openRunMaterialization } from ${JSON.stringify(new URL('../index.mjs', import.meta.url).href)};
      import { host, request, snapshot } from ${JSON.stringify(new URL('./support/runs.mjs', import.meta.url).href)};
      const event = { ...${JSON.stringify({ ...event, revision: 0 })}, revision: 1n };
      const corrected = { ...event, revision: 3n, model_id: 'B', outcome: 'failed' };
      ${source.toString()}
      const { grant, append } = source();
      append(corrected);
      let calls = 0;
      const chart = await openRunMaterialization({
        filename: process.argv[1], request,
        authorize() {
          if (++calls === 2 && ${staged}) process.exit(41);
          return grant;
        },
      });
      if ((await chart.refresh()).method === 'incremental') process.exit(42);
    `, filename], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, staged ? 41 : 42, result.stderr);
  }
  interrupt(true);
  const before = await open();
  assert.deepEqual((await before.read()).rows, first);
  before.close();
  interrupt(false);
  append(corrected);
  const after = await open();
  const replay = await after.refresh();
  assert.equal(replay.method, 'current');
  assert.deepEqual(replay.rows, second);
  assert.deepEqual(loads, { full: 1, changes: 0 });
  assert.equal(grant.snapshot.id, replay.source.snapshot_id);
});

test('verification is off by default and incremental refreshes never read the snapshot', async t => {
  const { append, loads, open } = await setup(t);
  const chart = await open();
  const initial = await chart.refresh();
  assert.equal(initial.method, 'snapshot');
  assert.equal(Object.hasOwn(initial, 'verified'), false);
  assert.equal(loads.full, 1);
  append(corrected);
  let report = await chart.refresh();
  assert.equal(report.method, 'incremental');
  assert.equal(Object.hasOwn(report, 'verified'), false);
  assert.equal(loads.full, 1);
  assert.deepEqual(report.rows, second);
  append({ ...event, revision: 4n, outcome: 'running', completed_at: null });
  report = await chart.refresh();
  assert.equal(report.method, 'incremental');
  assert.equal(Object.hasOwn(report, 'verified'), false);
  assert.equal(loads.full, 1);
  assert.deepEqual(report.rows, []);
});

test('verify_every 1 checks a consistent incremental refresh against a full rebuild', async t => {
  const { append, filename, loads, open } = await setup(t);
  const verified = await open({ verify_every: 1 });
  const plain = await open({ filename: filename + '.plain' });
  await verified.refresh();
  await plain.refresh();
  assert.equal(loads.full, 2);
  append(corrected);
  const before = loads.full;
  const unverified = await plain.refresh();
  assert.equal(loads.full, before);
  assert.equal(unverified.method, 'incremental');
  assert.equal(Object.hasOwn(unverified, 'verified'), false);
  assert.deepEqual(unverified.rows, second);
  const report = await verified.refresh();
  assert.equal(loads.full, before + 1);
  assert.equal(report.method, 'incremental');
  assert.equal(report.verified, true);
  assert.deepEqual(report.rows, unverified.rows);
  assert.deepEqual(report.rows, second);
});

test('verification detects a silent omission that the incremental feed accepts', async t => {
  const { append, batch, grant, filename, loads, open } = await setup(t);
  const plain = await open({ verify_every: 0 });
  const verified = await open({ filename: filename + '.verified', verify_every: 1 });
  await plain.refresh();
  const initial = await verified.refresh();
  const previous = grant.snapshot;
  append(corrected);
  const target = grant.snapshot;
  const honest = grant.readChanges;
  // The feed declares one contiguous position and a consistent count, but
  // repeats the already stored revision so the correction's effect is lost.
  grant.readChanges = from => ({
    ...batch([{ ...event, position: from.position + 1n }]),
    after: from.position, from_snapshot_id: from.id,
  });
  const omitted = await plain.refresh();
  assert.equal(omitted.method, 'incremental');
  assert.equal(Object.hasOwn(omitted, 'verified'), false);
  assert.deepEqual(omitted.rows, first);
  assert.equal(loads.full, 2);
  // The rebuild raises INVALID_RESULT: both results describe the same target
  // and the snapshot includes every ingested revision, but their counts differ.
  await rejects(verified.refresh(), 'INVALID_RESULT');
  assert.equal(loads.full, 3);
  await rejects(verified.read(), 'INCOMPLETE_SOURCE');
  grant.snapshot = previous;
  assert.deepEqual(await verified.read(), { ...initial, method: 'current' });
  grant.snapshot = target;
  grant.readChanges = honest;
  const recovered = await verified.refresh();
  assert.equal(recovered.method, 'incremental');
  assert.equal(recovered.verified, true);
  assert.deepEqual(recovered.rows, second);
});

test('verification rejects a snapshot for a different target and keeps the previous publication', async t => {
  const { append, grant, open } = await setup(t);
  const chart = await open({ verify_every: 1 });
  await chart.refresh();
  const previous = grant.snapshot;
  append(corrected);
  const target = grant.snapshot;
  const load = grant.readSnapshot;
  for (const patch of [
    { snapshot_id: 'other' }, { position: 1n }, { cutoff_revision: 9n },
    { source_id: 'other' }, { workspace_id: 'other' },
  ]) {
    grant.readSnapshot = () => ({ ...load(), ...patch });
    await rejects(chart.refresh(), 'INCOMPLETE_SOURCE');
    grant.snapshot = previous;
    assert.deepEqual((await chart.read()).rows, first);
    grant.snapshot = target;
  }
  grant.readSnapshot = load;
  const report = await chart.refresh();
  assert.equal(report.method, 'incremental');
  assert.equal(report.verified, true);
  assert.deepEqual(report.rows, second);
});

test('verify_every 3 verifies only the third incremental publication and resets after a snapshot', async t => {
  const { append, grant, loads, open } = await setup(t);
  const chart = await open({ verify_every: 3 });
  const honest = grant.readChanges;
  const initial = await chart.refresh();
  assert.equal(initial.method, 'snapshot');
  assert.equal(Object.hasOwn(initial, 'verified'), false);
  assert.equal(loads.full, 1);

  append(corrected);
  let report = await chart.refresh();
  assert.equal(report.method, 'incremental');
  assert.equal(Object.hasOwn(report, 'verified'), false);
  assert.equal(loads.full, 1);
  assert.deepEqual(report.rows, second);

  append({ ...event, revision: 2n });
  report = await chart.refresh();
  assert.equal(report.method, 'incremental');
  assert.equal(Object.hasOwn(report, 'verified'), false);
  assert.equal(loads.full, 1);
  assert.deepEqual(report.rows, second);

  append({ ...event, revision: 4n, outcome: 'running', completed_at: null });
  report = await chart.refresh();
  assert.equal(report.method, 'incremental');
  assert.equal(report.verified, true);
  assert.equal(loads.full, 2);
  assert.deepEqual(report.rows, []);

  grant.readChanges = () => null;
  append({ ...event, revision: 5n });
  report = await chart.refresh();
  assert.equal(report.method, 'snapshot');
  assert.equal(Object.hasOwn(report, 'verified'), false);
  assert.equal(loads.full, 3);
  assert.deepEqual(report.rows, first);
  grant.readChanges = honest;

  append({ ...event, revision: 6n, model_id: 'B', outcome: 'failed' });
  report = await chart.refresh();
  assert.equal(report.method, 'incremental');
  assert.equal(Object.hasOwn(report, 'verified'), false);
  assert.equal(loads.full, 3);
  assert.deepEqual(report.rows, second);

  append({ ...event, revision: 7n, completed_at: '2026-12-01T00:00:00Z' });
  report = await chart.refresh();
  assert.equal(report.method, 'incremental');
  assert.equal(Object.hasOwn(report, 'verified'), false);
  assert.equal(loads.full, 3);
  assert.deepEqual(report.rows, []);

  append({ ...event, revision: 8n, model_id: 'B', outcome: 'failed' });
  report = await chart.refresh();
  assert.equal(report.method, 'incremental');
  assert.equal(report.verified, true);
  assert.equal(loads.full, 4);
  assert.deepEqual(report.rows, second);
});

test('verify_every does not rebuild twice when the feed falls back to a snapshot', async t => {
  const { append, grant, loads, open } = await setup(t);
  const chart = await open({ verify_every: 1 });
  await chart.refresh();
  const before = loads.full;
  grant.readChanges = () => null;
  append(corrected);
  const report = await chart.refresh();
  assert.equal(report.method, 'snapshot');
  assert.equal(Object.hasOwn(report, 'verified'), false);
  assert.equal(loads.full, before + 1);
  assert.deepEqual(report.rows, second);
});

test('reject invalid verify_every values', async t => {
  const { open } = await setup(t);
  for (const value of [-1, 1.5, '1', NaN, 2 ** 53]) {
    await rejects(open({ verify_every: value }), 'INVALID_REQUEST');
  }
});
