import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { Database, AkidbSError } from '../index.js';
import { tempDir, dbPath, expectCode, expectInvalidArgument } from './support.mjs';

test('open creates a .db, reopens with create:false, and rejects a missing file', async (t) => {
  const dir = tempDir(t);
  const file = dbPath(dir, 'open.db');

  const db = await Database.open(file);
  assert.equal(db.closed, false);
  assert.equal(existsSync(file), true);

  const session = await db.connect();
  await session.execute('CREATE TABLE t (v INTEGER NOT NULL)');
  await session.execute('INSERT INTO t (v) VALUES (?)', [7]);
  await session.close();
  await db.close();
  assert.equal(db.closed, true);

  const reopened = await Database.open(file, { create: false });
  const read = await reopened.connect();
  assert.deepEqual(await read.query('SELECT v FROM t'), [{ v: 7 }]);
  await read.close();
  await reopened.close();

  await assert.rejects(
    Database.open(dbPath(dir, 'missing.db'), { create: false }),
    (error) =>
      error instanceof AkidbSError && error.code === 'AKIDB_S_IO',
  );
});

test('unsupported database paths reject with AKIDB_S_UNSUPPORTED', async (t) => {
  const dir = tempDir(t);
  for (const badPath of [
    ':memory:',
    'file:x.db',
    dbPath(dir, 'x.sqlite'),
  ]) {
    await assert.rejects(
      Database.open(badPath),
      expectCode('AKIDB_S_UNSUPPORTED'),
    );
  }
});

test('invalid open arguments reject as promises', async (t) => {
  const dir = tempDir(t);
  const file = dbPath(dir, 'args.db');

  const promise = Database.open(file, { create: 'yes' });
  assert.ok(promise instanceof Promise);
  await assert.rejects(promise, expectInvalidArgument);

  await assert.rejects(
    Database.open(file, { writePolicy: 'sometimes' }),
    expectInvalidArgument,
  );
  await assert.rejects(
    Database.open(file, { bigint: 1 }),
    expectInvalidArgument,
  );
  await assert.rejects(Database.open(42), expectInvalidArgument);
});
