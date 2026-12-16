import test from 'node:test';
import assert from 'node:assert/strict';
import { Database, Session, AkidbSError } from '../index.js';
import { tempDir, dbPath, expectCode } from './support.mjs';

test('a closed session rejects every operation with AKIDB_S_CLOSED', async (t) => {
  const dir = tempDir(t);
  const db = await Database.open(dbPath(dir, 'lifecycle.db'));
  try {
    const session = await db.connect();
    await session.execute('CREATE TABLE t (v INTEGER)');
    await session.close();
    assert.equal(session.closed, true);
    await session.close();

    await assert.rejects(
      session.execute('INSERT INTO t (v) VALUES (1)'),
      expectCode('AKIDB_S_CLOSED'),
    );
    await assert.rejects(
      session.query('SELECT * FROM t'),
      expectCode('AKIDB_S_CLOSED'),
    );
    await assert.rejects(
      session.queryArrays('SELECT * FROM t'),
      expectCode('AKIDB_S_CLOSED'),
    );
    await assert.rejects(
      session.executeBatch('INSERT INTO t (v) VALUES (1)'),
      expectCode('AKIDB_S_CLOSED'),
    );
    await assert.rejects(
      session.transaction(async () => {}),
      expectCode('AKIDB_S_CLOSED'),
    );
    await assert.rejects(
      session.setBusyTimeout(0),
      expectCode('AKIDB_S_CLOSED'),
    );
  } finally {
    await db.close();
  }
});

test('closing a database closes its sessions and is idempotent', async (t) => {
  const dir = tempDir(t);
  const db = await Database.open(dbPath(dir, 'db-close.db'));
  const first = await db.connect();
  const second = await db.connect();
  await first.execute('CREATE TABLE t (v INTEGER)');

  await db.close();
  assert.equal(db.closed, true);
  assert.equal(first.closed, true);
  assert.equal(second.closed, true);
  await db.close();

  await assert.rejects(first.execute('SELECT 1'), expectCode('AKIDB_S_CLOSED'));
  await assert.rejects(second.query('SELECT 1'), expectCode('AKIDB_S_CLOSED'));
  await assert.rejects(db.connect(), expectCode('AKIDB_S_CLOSED'));
  await assert.rejects(
    db.transaction(async () => {}),
    expectCode('AKIDB_S_CLOSED'),
  );
  await assert.rejects(
    db.writeBatch(['INSERT INTO t (v) VALUES (1)']),
    expectCode('AKIDB_S_CLOSED'),
  );
  await assert.rejects(
    db.backup(dbPath(dir, 'unused-backup.db')),
    expectCode('AKIDB_S_CLOSED'),
  );
  await assert.rejects(
    db.exportSqlite(dbPath(dir, 'unused-export.sqlite')),
    expectCode('AKIDB_S_CLOSED'),
  );
});

test('closing a session during a transaction discards uncommitted rows', async (t) => {
  const dir = tempDir(t);
  const db = await Database.open(dbPath(dir, 'mid-tx.db'));
  const session = await db.connect();
  const reader = await db.connect();
  try {
    await session.execute('CREATE TABLE t (v INTEGER)');

    let signalStarted;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });

    const transaction = session.transaction(async (tx) => {
      await tx.execute('INSERT INTO t (v) VALUES (?)', [42]);
      signalStarted();
      await gate;
      return 'finished';
    });

    await started;
    await session.close();
    release();
    await assert.rejects(
      transaction,
      (error) =>
        error instanceof AkidbSError && error.code === 'AKIDB_S_CLOSED',
    );
    assert.deepEqual(await reader.query('SELECT count(*) AS n FROM t'), [
      { n: 0 },
    ]);
  } finally {
    await reader.close();
    await session.close();
    await db.close();
  }
});

test('database.transaction opens and always closes a fresh session', async (t) => {
  const dir = tempDir(t);
  const db = await Database.open(dbPath(dir, 'db-transaction.db'));
  try {
    const session = await db.connect();
    await session.execute('CREATE TABLE t (v INTEGER NOT NULL CHECK (v > 0))');
    await session.close();

    const value = await db.transaction(async (tx) => {
      await tx.execute('INSERT INTO t (v) VALUES (?)', [1]);
      return 11;
    });
    assert.equal(value, 11);

    const original = new Error('abort');
    await assert.rejects(
      db.transaction(async (tx) => {
        await tx.execute('INSERT INTO t (v) VALUES (?)', [2]);
        throw original;
      }),
      (error) => error === original,
    );
    await assert.rejects(
      db.transaction(async (tx) => {
        await tx.execute('INSERT INTO t (v) VALUES (?)', [-1]);
      }),
      expectCode('AKIDB_S_CONSTRAINT'),
    );

    const reader = await db.connect();
    try {
      assert.deepEqual(await reader.query('SELECT v FROM t ORDER BY v'), [
        { v: 1 },
      ]);
    } finally {
      await reader.close();
    }
  } finally {
    await db.close();
  }
});

test('concurrent close calls all resolve without unhandled rejections', async (t) => {
  const dir = tempDir(t);
  let unhandled = false;
  const onUnhandled = () => {
    unhandled = true;
  };
  process.once('unhandledRejection', onUnhandled);
  try {
    const db = await Database.open(dbPath(dir, 'concurrent-close.db'));
    const session = await db.connect();
    await session.execute('CREATE TABLE t (v INTEGER)');
    await Promise.all([session.close(), session.close()]);
    assert.equal(session.closed, true);
    await Promise.all([db.close(), db.close()]);
    assert.equal(db.closed, true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(unhandled, false);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

test('closing the database during session setup rejects the connection', async (t) => {
  const dir = tempDir(t);
  const db = await Database.open(dbPath(dir, 'close-during-setup.db'));
  const setBusyTimeout = Session.prototype.setBusyTimeout;
  const configured = Promise.withResolvers();
  const resume = Promise.withResolvers();
  t.mock.method(Session.prototype, 'setBusyTimeout', async function (ms) {
    try {
      await setBusyTimeout.call(this, ms);
    } finally {
      configured.resolve();
    }
    await resume.promise;
  });

  const connect = db.connect({ busyTimeoutMs: 100 });
  try {
    await configured.promise;
    await db.close();
  } finally {
    resume.resolve();
    await db.close();
  }
  await assert.rejects(connect, expectCode('AKIDB_S_CLOSED'));
});
