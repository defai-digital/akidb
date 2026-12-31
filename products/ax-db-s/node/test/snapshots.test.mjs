import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Database, AkidbSError } from '../index.js';
import { tempDir, dbPath } from './support.mjs';

function pragmaValue(stock, pragma) {
  const row = stock.prepare(`PRAGMA ${pragma}`).get();
  const key = Object.keys(row)[0];
  return row[key];
}

test('backup, verifyBackup and restore reproduce the data', async (t) => {
  const dir = tempDir(t);
  const db = await Database.open(dbPath(dir, 'source.db'));
  try {
    const session = await db.connect();
    await session.execute(
      'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)',
    );
    await session.execute(
      'INSERT INTO notes (body) VALUES (?), (?)',
      ['one', 'two'],
    );
    await session.close();

    const backupPath = join(dir, 'backup.db');
    await db.backup(backupPath);
    await Database.verifyBackup(backupPath);

    const restoredPath = join(dir, 'restored.db');
    await Database.restore(backupPath, restoredPath);

    const restored = await Database.open(restoredPath, { create: false });
    try {
      const restoredSession = await restored.connect();
      try {
        assert.deepEqual(
          await restoredSession.query('SELECT id, body FROM notes ORDER BY id'),
          [
            { id: 1, body: 'one' },
            { id: 2, body: 'two' },
          ],
        );
      } finally {
        await restoredSession.close();
      }
    } finally {
      await restored.close();
    }

    const truncatedPath = join(dir, 'truncated.db');
    const bytes = readFileSync(backupPath);
    writeFileSync(truncatedPath, bytes.subarray(0, 100));
    await assert.rejects(
      Database.verifyBackup(truncatedPath),
      (error) =>
        error instanceof AkidbSError && error.code === 'AKIDB_S_VERIFICATION',
    );

    const occupied = join(dir, 'occupied.db');
    writeFileSync(occupied, 'occupied');
    await assert.rejects(
      Database.restore(backupPath, occupied),
      (error) =>
        error instanceof AkidbSError && error.code === 'AKIDB_S_IO',
    );
    assert.equal(readFileSync(occupied, 'utf8'), 'occupied');
  } finally {
    await db.close();
  }
});

test('exportSqlite writes readable SQLite and importSqlite preserves the source journal mode', async (t) => {
  const dir = tempDir(t);
  const db = await Database.open(dbPath(dir, 'items.db'));
  const exportPath = join(dir, 'exported.sqlite');
  try {
    const session = await db.connect();
    await session.execute(
      'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, qty INTEGER NOT NULL)',
    );
    await session.execute(
      'INSERT INTO items (name, qty) VALUES (?, ?), (?, ?)',
      ['alpha', 3, 'beta', 4],
    );
    await session.close();
    await db.exportSqlite(exportPath);

    const exported = new DatabaseSync(exportPath);
    try {
      const rows = exported
        .prepare('SELECT id, name, qty FROM items ORDER BY id')
        .all();
      assert.deepEqual(
        rows.map((row) => ({
          id: row.id,
          name: row.name,
          qty: row.qty,
        })),
        [
          { id: 1, name: 'alpha', qty: 3 },
          { id: 2, name: 'beta', qty: 4 },
        ],
      );
    } finally {
      exported.close();
    }
  } finally {
    await db.close();
  }

  const sourcePath = join(dir, 'legacy.sqlite');
  const source = new DatabaseSync(sourcePath);
  let modeBefore;
  try {
    source.exec(
      'CREATE TABLE legacy (id INTEGER PRIMARY KEY, label TEXT, n INTEGER)',
    );
    source
      .prepare('INSERT INTO legacy (label, n) VALUES (?, ?)')
      .run('first', 10);
    source
      .prepare('INSERT INTO legacy (label, n) VALUES (?, ?)')
      .run('second', 20);
    modeBefore = pragmaValue(source, 'journal_mode');
  } finally {
    source.close();
  }

  const imported = await Database.importSqlite(
    sourcePath,
    join(dir, 'imported.db'),
  );
  try {
    const session = await imported.connect();
    try {
      assert.deepEqual(
        await session.query('SELECT id, label, n FROM legacy ORDER BY id'),
        [
          { id: 1, label: 'first', n: 10 },
          { id: 2, label: 'second', n: 20 },
        ],
      );
    } finally {
      await session.close();
    }
  } finally {
    await imported.close();
  }

  const after = new DatabaseSync(sourcePath);
  try {
    assert.equal(pragmaValue(after, 'journal_mode'), modeBefore);
    assert.equal(
      after.prepare('SELECT count(*) AS n FROM legacy').get().n,
      2,
    );
  } finally {
    after.close();
  }
});

test('importSqlite imports from an open WAL-mode source without modifying it', async (t) => {
  const dir = tempDir(t);
  const sourcePath = join(dir, 'wal-source.sqlite');
  const source = new DatabaseSync(sourcePath);
  try {
    assert.equal(
      source.prepare('PRAGMA journal_mode = WAL').get().journal_mode,
      'wal',
    );
    source.exec(
      'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)',
    );
    source.prepare('INSERT INTO items (name) VALUES (?)').run('alpha');
    source.prepare('INSERT INTO items (name) VALUES (?)').run('beta');

    const imported = await Database.importSqlite(
      sourcePath,
      join(dir, 'wal-imported.db'),
    );
    try {
      const session = await imported.connect();
      try {
        assert.deepEqual(
          await session.query('SELECT id, name FROM items ORDER BY id'),
          [
            { id: 1, name: 'alpha' },
            { id: 2, name: 'beta' },
          ],
        );
      } finally {
        await session.close();
      }
    } finally {
      await imported.close();
    }

    assert.equal(pragmaValue(source, 'journal_mode'), 'wal');
    assert.equal(source.prepare('SELECT count(*) AS n FROM items').get().n, 2);
  } finally {
    source.close();
  }
});

test('importSqlite reads an unfinished WAL and leaves the source files as they were', async (t) => {
  const dir = tempDir(t);
  const livePath = join(dir, 'live.sqlite');
  const sourcePath = join(dir, 'idle.sqlite');
  const digest = (file) =>
    createHash('sha256').update(readFileSync(file)).digest('hex');

  // Copy a database while its rows are still only in the WAL. The copy has
  // no connection of its own, so the importer's is the only one it ever gets.
  const live = new DatabaseSync(livePath);
  try {
    assert.equal(
      live.prepare('PRAGMA journal_mode = WAL').get().journal_mode,
      'wal',
    );
    live.exec('PRAGMA wal_autocheckpoint = 0');
    live.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
    live.prepare('INSERT INTO items (name) VALUES (?)').run('only in the WAL');
    copyFileSync(livePath, sourcePath);
    copyFileSync(`${livePath}-wal`, `${sourcePath}-wal`);
  } finally {
    live.close();
  }
  const main = digest(sourcePath);
  const wal = digest(`${sourcePath}-wal`);

  const imported = await Database.importSqlite(sourcePath, join(dir, 'idle.db'));
  try {
    assert.deepEqual(
      await imported.transaction((tx) => tx.query('SELECT id, name FROM items')),
      [{ id: 1, name: 'only in the WAL' }],
    );
  } finally {
    await imported.close();
  }

  // A read-write connection would have checkpointed the WAL into the main
  // file and deleted it when it closed.
  assert.equal(digest(sourcePath), main);
  assert.equal(existsSync(`${sourcePath}-wal`), true);
  assert.equal(digest(`${sourcePath}-wal`), wal);
});
