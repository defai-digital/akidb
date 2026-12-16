import test from 'node:test';
import assert from 'node:assert/strict';
import { Database } from '../index.js';
import { tempDir, dbPath, expectCode } from './support.mjs';

async function setup(t) {
  const dir = tempDir(t);
  const db = await Database.open(dbPath(dir, 'statements.db'));
  const session = await db.connect();
  await session.execute(
    'CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER NOT NULL CHECK (v > 0))',
  );
  return { db, session };
}

test('execute and query enforce managed statement kinds', async (t) => {
  const { db, session } = await setup(t);
  try {
    await assert.rejects(
      session.execute('SELECT 1'),
      expectCode('AKIDB_S_MISUSE'),
    );
    await assert.rejects(
      session.execute('INSERT INTO t (v) VALUES (1) RETURNING id'),
      expectCode('AKIDB_S_MISUSE'),
    );
    assert.deepEqual(await session.query('SELECT count(*) AS n FROM t'), [
      { n: 0 },
    ]);

    await assert.rejects(
      session.query('INSERT INTO t (v) VALUES (1)'),
      expectCode('AKIDB_S_MISUSE'),
    );
    assert.deepEqual(await session.query('SELECT count(*) AS n FROM t'), [
      { n: 0 },
    ]);

    const returned = await session.query(
      'INSERT INTO t (v) VALUES (?), (?) RETURNING id, v',
      [1, 2],
    );
    assert.deepEqual(returned, [
      { id: 1, v: 1 },
      { id: 2, v: 2 },
    ]);
  } finally {
    await session.close();
    await db.close();
  }
});

test('single-statement enforcement and forbidden SQL reject with AKIDB_S_MISUSE', async (t) => {
  const { db, session } = await setup(t);
  try {
    await assert.rejects(
      session.execute('INSERT INTO t (v) VALUES (1); INSERT INTO t (v) VALUES (2)'),
      expectCode('AKIDB_S_MISUSE'),
    );
    await assert.rejects(
      session.query('SELECT 1; SELECT 2'),
      expectCode('AKIDB_S_MISUSE'),
    );
    assert.deepEqual(await session.query('SELECT count(*) AS n FROM t'), [
      { n: 0 },
    ]);

    const forbidden = [
      'BEGIN',
      'BEGIN IMMEDIATE',
      'COMMIT',
      'ROLLBACK',
      'SAVEPOINT s',
      'RELEASE s',
      'ATTACH DATABASE ? AS other',
      'DETACH DATABASE other',
      'PRAGMA user_version = 1',
      'PRAGMA foreign_keys = OFF',
    ];
    for (const sql of forbidden) {
      await assert.rejects(
        session.execute(sql, sql.includes('?') ? ['other'] : undefined),
        expectCode('AKIDB_S_MISUSE'),
      );
    }
    assert.deepEqual(await session.query('SELECT count(*) AS n FROM t'), [
      { n: 0 },
    ]);
  } finally {
    await session.close();
    await db.close();
  }
});

test('executeBatch runs multi-statement scripts and rolls back failures', async (t) => {
  const { db, session } = await setup(t);
  try {
    await session.executeBatch(
      'INSERT INTO t (v) VALUES (1); INSERT INTO t (v) VALUES (2); INSERT INTO t (v) VALUES (3);',
    );
    assert.deepEqual(
      await session.query('SELECT v FROM t ORDER BY v'),
      [{ v: 1 }, { v: 2 }, { v: 3 }],
    );

    await assert.rejects(
      session.executeBatch(
        'INSERT INTO t (v) VALUES (10); INSERT INTO t (v) VALUES (-1); INSERT INTO t (v) VALUES (11);',
      ),
      expectCode('AKIDB_S_CONSTRAINT'),
    );
    assert.deepEqual(
      await session.query('SELECT v FROM t ORDER BY v'),
      [{ v: 1 }, { v: 2 }, { v: 3 }],
    );
  } finally {
    await session.close();
    await db.close();
  }
});
