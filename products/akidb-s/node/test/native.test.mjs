// Drive the private binding without index.js. The public wrapper already
// stops these sequences, so only this file shows that the session thread
// refuses them by itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tempDir } from './support.mjs';

const require = createRequire(import.meta.url);
const addon = require('../native.js');
const raw = require(`../akidb-s.${process.platform}-${process.arch}.node`);

const rejectsWith = (promise, pattern) =>
  assert.rejects(promise, (error) => {
    assert.match(error.message, pattern);
    return true;
  });
const misuse = (promise) => rejectsWith(promise, /^AKIDB_S_MISUSE: /);
const count = async (session, scope = 0) =>
  (await session.query('SELECT count(*) FROM t', null, [], false, scope)).rows[0][0];

async function open(t) {
  const db = await addon.openDatabase(join(tempDir(t), 'native.db'), true, false);
  const session = await db.connect();
  await session.execute('CREATE TABLE t (v INTEGER NOT NULL)', null, [], 0);
  return { db, session };
}

test('a statement runs only in the transaction scope it names', async (t) => {
  const { db, session } = await open(t);
  try {
    // Queue everything at once, as a re-entrant caller could.
    const begun = session.begin(false, 7);
    const standalone = session.execute('INSERT INTO t VALUES (1)', null, [], 0);
    const foreign = session.execute('INSERT INTO t VALUES (2)', null, [], 8);
    const inside = session.execute('INSERT INTO t VALUES (3)', null, [], 7);
    const wrongCommit = session.commit(8);
    const nested = session.begin(false, 9);
    await begun;
    await misuse(standalone);
    await misuse(foreign);
    assert.equal(await inside, 1);
    await misuse(wrongCommit);
    await misuse(nested);
    assert.equal(await count(session, 7), 1);
    await session.rollback(7);
    assert.equal(await count(session), 0);

    // The finished scope, and one that never began, are refused afterwards.
    await misuse(session.execute('INSERT INTO t VALUES (4)', null, [], 7));
    await misuse(session.query('SELECT v FROM t', null, [], false, 7));
    await misuse(session.executeBatch('INSERT INTO t VALUES (5)', 7));
    await misuse(session.commit(7));
    await misuse(session.rollback(7));
    await misuse(session.begin(false, 0));
    assert.equal(await count(session), 0);

    await session.begin(true, 10);
    assert.equal(await session.execute('INSERT INTO t VALUES (6)', null, [], 10), 1);
    await session.commit(10);
    assert.equal(await count(session), 1);
  } finally {
    await session.close();
    await db.close();
  }
});

test('a statement queued behind a failed begin does not run on its own', async (t) => {
  const { db, session } = await open(t);
  const holder = await db.connect();
  try {
    await holder.begin(true, 1);
    await session.setBusyTimeout(0);
    const begun = session.begin(true, 2);
    const queued = session.execute('INSERT INTO t VALUES (1)', null, [], 2);
    await rejectsWith(begun, /^AKIDB_S_CONTENTION: /);
    await misuse(queued);
    await holder.rollback(1);
    assert.equal(await count(session), 0);
  } finally {
    await holder.close();
    await session.close();
    await db.close();
  }
});

test('closing twice settles both promises and later calls report closed', async (t) => {
  const { db, session } = await open(t);
  const rejections = [];
  const listener = (reason) => rejections.push(reason);
  process.on('unhandledRejection', listener);
  try {
    await Promise.all([session.close(), session.close(), session.close()]);
    await rejectsWith(session.execute('INSERT INTO t VALUES (1)', null, [], 0), /^AKIDB_S_CLOSED: /);
    await rejectsWith(session.begin(false, 1), /^AKIDB_S_CLOSED: /);
    await Promise.all([db.close(), db.close()]);
    await rejectsWith(db.connect(), /^AKIDB_S_CLOSED: /);
    await rejectsWith(db.writeBatch([], 0, false), /^AKIDB_S_CLOSED: /);
    await rejectsWith(db.backup(join(tempDir(t), 'copy.db')), /^AKIDB_S_CLOSED: /);
    // Give an orphaned rejection a chance to surface.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(rejections, []);
  } finally {
    process.off('unhandledRejection', listener);
  }
});

test('an empty native batch still validates retry options', async (t) => {
  const { db, session } = await open(t);
  try {
    await rejectsWith(db.writeBatch([], 256, false), /^AKIDB_S_INVALID_ARGUMENT: /);
    assert.deepEqual(await db.writeBatch([], 0, false), []);
  } finally {
    await session.close();
    await db.close();
  }
});

test('bad native parameters reject without reaching the engine', async (t) => {
  const { db, session } = await open(t);
  try {
    const invalid = (promise) => rejectsWith(promise, /^AKIDB_S_INVALID_ARGUMENT: /);
    await invalid(session.execute('INSERT INTO t VALUES (?)', null, [Number.NaN], 0));
    await invalid(session.execute('INSERT INTO t VALUES (?)', null, [1n << 63n], 0));
    await invalid(session.execute('INSERT INTO t VALUES (?)', null, [-(1n << 63n) - 1n], 0));
    await invalid(session.execute('INSERT INTO t VALUES (:v)', [':v', ':w'], [1], 0));
    await invalid(session.setBusyTimeout(-1));
    await invalid(db.writeBatch([{ sql: 'INSERT INTO t VALUES (1)', names: null, values: [] }], 256, false));
    assert.equal(await session.execute('INSERT INTO t VALUES (?)', null, [-(1n << 63n)], 0), 1);
    assert.deepEqual(
      (await session.query('SELECT v FROM t', null, [], true, 0)).rows,
      [[-(1n << 63n)]],
    );
  } finally {
    await session.close();
    await db.close();
  }
});

test('native calls require a handle of the matching type', async (t) => {
  const db = await raw.openDatabase(join(tempDir(t), 'typed.db'), true, false);
  const session = await raw.database.connect(db);
  try {
    for (const value of [null, undefined, {}, db]) {
      assert.throws(() => raw.session.close(value), { code: 'InvalidArg' });
    }
    for (const value of [null, undefined, {}, session]) {
      assert.throws(() => raw.database.close(value), { code: 'InvalidArg' });
    }
    const row = await raw.session.query(session, 'SELECT 1', null, [], false, 0);
    assert.deepEqual(row.rows, [[1]]);
    const second = await raw.database.connect(db);
    await raw.session.close(second);
  } finally {
    await raw.session.close(session);
    await raw.database.close(db);
  }
});

test('a detached method stays bound to its original handle', async (t) => {
  const { db, session } = await open(t);
  const other = await db.connect();
  try {
    const close = session.close;
    await close.call(other);
    await rejectsWith(count(session), /^AKIDB_S_CLOSED: /);
    assert.equal(await count(other), 0);
  } finally {
    await other.close();
    await session.close();
    await db.close();
  }
});
