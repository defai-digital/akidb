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

test('database close waits for a submitted batch and rejects subsequent writes', async (t) => {
  const file = dbPath(tempDir(t));
  const db = await Database.open(file, { writePolicy: 'immediate' });
  const other = await Database.open(file, { create: false });
  const reader = await other.connect();
  const writerStarted = Promise.withResolvers();
  const releaseWriter = Promise.withResolvers();
  const events = [];
  const nativeClose = db._native.close;
  t.mock.method(db._native, 'close', function () {
    events.push('release native handle');
    return nativeClose.call(this);
  });

  try {
    await reader.execute('CREATE TABLE t (v INTEGER)');
    const writer = reader.transaction(async () => {
      writerStarted.resolve();
      await releaseWriter.promise;
    }, { immediate: true });
    await writerStarted.promise;

    const batch = db.writeBatch(['INSERT INTO t VALUES (1)']).then(() => {
      events.push('commit batch');
    });
    const closing = db.close();
    assert.equal(db.close(), closing);
    await assert.rejects(
      db.writeBatch(['INSERT INTO t VALUES (2)']),
      expectCode('AKIDB_S_CLOSED'),
    );
    releaseWriter.resolve();
    await Promise.all([writer, batch, closing]);

    assert.deepEqual(events, ['commit batch', 'release native handle']);
    assert.deepEqual(await reader.query('SELECT v FROM t'), [{ v: 1 }]);
  } finally {
    releaseWriter.resolve();
    await Promise.all([db.close(), other.close()]);
  }
});

test('database close releases its session writer before draining its batch', async (t) => {
  const file = dbPath(tempDir(t));
  const db = await Database.open(file, { writePolicy: 'immediate' });
  const session = await db.connect();
  const writerStarted = Promise.withResolvers();
  const releaseCallback = Promise.withResolvers();

  try {
    await session.execute('CREATE TABLE t (v INTEGER)');
    const transaction = session.transaction(async (tx) => {
      await tx.execute('INSERT INTO t VALUES (11)');
      writerStarted.resolve();
      await releaseCallback.promise;
    }, { immediate: true });
    const cancelled = assert.rejects(transaction, expectCode('AKIDB_S_CLOSED'));
    await writerStarted.promise;

    const batch = db.writeBatch(['INSERT INTO t VALUES (22)']);
    await Promise.all([batch, db.close()]);
    releaseCallback.resolve();
    await cancelled;

    const reopened = await Database.open(file, { create: false });
    try {
      const reader = await reopened.connect();
      assert.deepEqual(await reader.query('SELECT v FROM t'), [{ v: 22 }]);
    } finally {
      await reopened.close();
    }
  } finally {
    releaseCallback.resolve();
    await db.close();
  }
});

test('database close waits for a session already closing', async (t) => {
  const db = await Database.open(dbPath(tempDir(t)));
  const session = await db.connect();
  const releaseSession = Promise.withResolvers();
  const events = [];
  const closeSession = session._native.close;
  const closeDatabase = db._native.close;
  t.mock.method(session._native, 'close', async function () {
    await releaseSession.promise;
    await closeSession.call(this);
    events.push('release session');
  });
  t.mock.method(db._native, 'close', function () {
    events.push('release native handle');
    return closeDatabase.call(this);
  });

  const sessionClosing = session.close();
  const dbClosing = db.close();
  releaseSession.resolve();
  await Promise.all([sessionClosing, dbClosing]);
  assert.deepEqual(events, ['release session', 'release native handle']);
});

test('database close waits for a connection arriving after shutdown starts', async (t) => {
  const db = await Database.open(dbPath(tempDir(t)));
  const nativeConnect = db._native.connect;
  const nativeClose = db._native.close;
  const ready = Promise.withResolvers();
  const deliver = Promise.withResolvers();
  const events = [];
  t.mock.method(db._native, 'connect', async function () {
    const session = await nativeConnect.call(this);
    const closeSession = session.close;
    t.mock.method(session, 'close', async function () {
      await closeSession.call(this);
      events.push('release session');
    });
    ready.resolve();
    await deliver.promise;
    return session;
  });
  t.mock.method(db._native, 'close', function () {
    events.push('release native handle');
    return nativeClose.call(this);
  });

  const connecting = assert.rejects(db.connect(), expectCode('AKIDB_S_CLOSED'));
  try {
    await ready.promise;
    const closing = db.close();
    deliver.resolve();
    await Promise.all([connecting, closing]);
    assert.deepEqual(events, ['release session', 'release native handle']);
  } finally {
    deliver.resolve();
    await db.close();
  }
});

test('database close drains a rejected snapshot operation without changing its error', async (t) => {
  const dir = tempDir(t);
  const db = await Database.open(dbPath(dir));
  const releaseExport = Promise.withResolvers();
  const original = new AkidbSError('AKIDB_S_SNAPSHOT_BUSY', 'the export could not finish');
  const events = [];
  const nativeClose = db._native.close;
  t.mock.method(db._native, 'exportSqlite', async () => {
    await releaseExport.promise;
    events.push('reject export');
    throw original;
  });
  t.mock.method(db._native, 'close', function () {
    events.push('release native handle');
    return nativeClose.call(this);
  });

  const rejected = assert.rejects(
    db.exportSqlite(dbPath(dir, 'export.sqlite')),
    (error) => error === original,
  );
  const closing = db.close();
  releaseExport.resolve();
  await Promise.all([rejected, closing]);
  assert.deepEqual(events, ['reject export', 'release native handle']);
});
