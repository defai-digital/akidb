import test from 'node:test';
import assert from 'node:assert/strict';
import { Database, AkidbSError } from '../index.js';
import { tempDir, dbPath, expectCode, expectInvalidArgument } from './support.mjs';

async function setup(t) {
  const dir = tempDir(t);
  const db = await Database.open(dbPath(dir, 'batch.db'));
  const session = await db.connect();
  await session.execute(
    'CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER NOT NULL CHECK (v > 0))',
  );
  await session.close();
  return { db };
}

test('writeBatch applies statements atomically and returns per-statement results', async (t) => {
  const { db } = await setup(t);
  try {
    const results = await db.writeBatch([
      { sql: 'INSERT INTO t (v) VALUES (?)', params: [1] },
      'INSERT INTO t (v) VALUES (2)',
      { sql: 'UPDATE t SET v = v + 10 WHERE id = ?', params: [1] },
    ]);
    assert.equal(results.length, 3);
    assert.equal(results[0].changes, 1);
    assert.equal(results[1].changes, 1);
    assert.equal(results[2].changes, 1);
    assert.equal(results[0].lastInsertRowid, 1);
    assert.equal(results[1].lastInsertRowid, 2);
    assert.deepEqual(results[0].columns, []);
    assert.deepEqual(results[0].rows, []);

    const session = await db.connect();
    try {
      assert.deepEqual(
        await session.query('SELECT id, v FROM t ORDER BY id'),
        [
          { id: 1, v: 11 },
          { id: 2, v: 2 },
        ],
      );
    } finally {
      await session.close();
    }

    assert.deepEqual(await db.writeBatch([]), []);
  } finally {
    await db.close();
  }
});

test('writeBatch returns RETURNING rows and honors bigint', async (t) => {
  const { db } = await setup(t);
  try {
    const returned = await db.writeBatch([
      {
        sql: 'INSERT INTO t (v) VALUES (?) RETURNING id, v',
        params: [5],
      },
    ]);
    assert.equal(returned.length, 1);
    assert.deepEqual(returned[0].columns, ['id', 'v']);
    assert.equal(returned[0].rows.length, 1);
    assert.equal(returned[0].rows[0][0], 1);
    assert.equal(returned[0].rows[0][1], 5);
    assert.equal(typeof returned[0].changes, 'number');

    const big = await db.writeBatch(
      [{ sql: 'INSERT INTO t (v) VALUES (?) RETURNING id, v', params: [7] }],
      { bigint: true },
    );
    assert.equal(typeof big[0].rows[0][0], 'bigint');
    assert.equal(typeof big[0].rows[0][1], 'bigint');
    assert.equal(big[0].rows[0][1], 7n);
    assert.equal(typeof big[0].lastInsertRowid, 'bigint');
  } finally {
    await db.close();
  }
});

test('writeBatch rolls back all statements on failure and reports statementIndex', async (t) => {
  const { db } = await setup(t);
  try {
    await db.writeBatch([{ sql: 'INSERT INTO t (v) VALUES (?)', params: [1] }]);
    await assert.rejects(
      db.writeBatch([
        { sql: 'INSERT INTO t (v) VALUES (?)', params: [100] },
        { sql: 'INSERT INTO t (v) VALUES (?)', params: [-5] },
        { sql: 'INSERT INTO t (v) VALUES (?)', params: [101] },
      ]),
      (error) => {
        assert.ok(error instanceof AkidbSError);
        assert.equal(error.code, 'AKIDB_S_CONSTRAINT');
        assert.equal(error.statementIndex, 1);
        return true;
      },
    );
    const session = await db.connect();
    try {
      assert.deepEqual(
        await session.query('SELECT v FROM t ORDER BY id'),
        [{ v: 1 }],
      );
    } finally {
      await session.close();
    }
  } finally {
    await db.close();
  }
});

test('writeBatch rejects non-DML statements and invalid options', async (t) => {
  const { db } = await setup(t);
  try {
    await assert.rejects(
      db.writeBatch(['SELECT 1']),
      (error) => {
        assert.ok(error instanceof AkidbSError);
        assert.equal(error.code, 'AKIDB_S_MISUSE');
        assert.equal(error.statementIndex, 0);
        return true;
      },
    );
    await assert.rejects(
      db.writeBatch(['CREATE TABLE other (x INTEGER)']),
      expectCode('AKIDB_S_MISUSE'),
    );
    await assert.rejects(
      db.writeBatch('INSERT INTO t (v) VALUES (1)'),
      expectInvalidArgument,
    );
    await assert.rejects(
      db.writeBatch([{ sql: 'INSERT INTO t (v) VALUES (1)', params: [1, 2] }]),
      expectCode('AKIDB_S_MISUSE'),
    );
    for (const maxRetries of [-1, 1.5, 256, '1', Number.NaN]) {
      await assert.rejects(
        db.writeBatch(
          [{ sql: 'INSERT INTO t (v) VALUES (?)', params: [1] }],
          { maxRetries },
        ),
        expectInvalidArgument,
      );
    }
    const ok = await db.writeBatch(
      [{ sql: 'INSERT INTO t (v) VALUES (?)', params: [2] }],
      { maxRetries: 255 },
    );
    assert.equal(ok.length, 1);
  } finally {
    await db.close();
  }
});

test('eight sessions insert concurrently through Promise.all', async (t) => {
  const dir = tempDir(t);
  const db = await Database.open(dbPath(dir, 'concurrency.db'));
  const sessions = [];
  try {
    const setup = await db.connect();
    await setup.execute(
      'CREATE TABLE conc (id INTEGER PRIMARY KEY, worker INTEGER NOT NULL)',
    );
    await setup.close();
    for (let index = 0; index < 8; index += 1) {
      sessions.push(await db.connect());
    }
    await Promise.all(
      sessions.map(async (session, worker) => {
        for (let i = 0; i < 50; i += 1) {
          await session.execute(
            'INSERT INTO conc (id, worker) VALUES (?, ?)',
            [worker * 1000 + i, worker],
          );
        }
      }),
    );
    const reader = await db.connect();
    try {
      assert.deepEqual(await reader.query('SELECT count(*) AS n FROM conc'), [
        { n: 400 },
      ]);
    } finally {
      await reader.close();
    }
  } finally {
    for (const session of sessions) {
      await session.close();
    }
    await db.close();
  }
});

test('the event loop stays responsive during a 20,000-row insert transaction', async (t) => {
  const dir = tempDir(t);
  const db = await Database.open(dbPath(dir, 'event-loop.db'));
  const session = await db.connect();
  try {
    await session.execute('CREATE TABLE big (v INTEGER)');
    const statements = [];
    for (let batch = 0; batch < 20; batch += 1) {
      const values = [];
      for (let i = 0; i < 1000; i += 1) {
        values.push(`(${batch * 1000 + i})`);
      }
      statements.push(`INSERT INTO big (v) VALUES ${values.join(',')};`);
    }
    const script = statements.join('\n');

    let completed = false;
    let observedBeforeCompletion = null;
    let timerDone;
    const timerPromise = new Promise((resolve) => {
      timerDone = resolve;
    });

    await session.transaction(async (tx) => {
      setTimeout(() => {
        observedBeforeCompletion = !completed;
        timerDone();
      }, 0);
      await tx.executeBatch(script);
    });
    completed = true;
    await timerPromise;
    assert.equal(observedBeforeCompletion, true);
    assert.deepEqual(await session.query('SELECT count(*) AS n FROM big'), [
      { n: 20_000 },
    ]);
  } finally {
    await session.close();
    await db.close();
  }
});

test('writeBatch reports a large lastInsertRowid as bigint without bigint:true', async (t) => {
  const { db } = await setup(t);
  try {
    const results = await db.writeBatch([
      {
        sql: 'INSERT INTO t (id, v) VALUES (?, ?)',
        params: [9007199254740993n, 1],
      },
    ]);
    assert.equal(results.length, 1);
    assert.equal(typeof results[0].lastInsertRowid, 'bigint');
    assert.equal(results[0].lastInsertRowid, 9007199254740993n);
    const session = await db.connect();
    try {
      assert.deepEqual(
        await session.query(
          'SELECT count(*) AS n FROM t WHERE id = ?',
          [9007199254740993n],
        ),
        [{ n: 1 }],
      );
    } finally {
      await session.close();
    }
  } finally {
    await db.close();
  }
});
