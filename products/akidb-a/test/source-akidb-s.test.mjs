// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AnalysisError, stageAkidbSSnapshot } from '../index.mjs';

const unused = {
  run() { throw new Error('DuckDB is not expected'); },
  prepare() { throw new Error('DuckDB is not expected'); },
};

const marker = {
  sql: `SELECT cutoff_revision, coverage_start, coverage_end_exclusive, observed_ms
    FROM report_marker WHERE workspace = ?1`,
};

const tables = {
  runs: {
    sql: 'SELECT id, revision FROM runs WHERE workspace = ?1',
    columns: [{ name: 'id', type: 'VARCHAR' }, { name: 'revision', type: 'BIGINT' }],
  },
};

const validOptions = (overrides = {}) => ({
  file: '/nonexistent/akidb-s.sqlite',
  connection: unused,
  workspace_id: 'cedar',
  marker,
  tables,
  ...overrides,
});

const rejected = (promise, code) => assert.rejects(promise, error => {
  assert.ok(error instanceof AnalysisError);
  assert.equal(error.code, code);
  return true;
});

async function withTempDir(run) {
  const directory = await mkdtemp(join(tmpdir(), 'akidb-a-source-unit-'));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

function headerBytes(version = 1) {
  const bytes = Buffer.alloc(100);
  Buffer.from('SQLite format 3\0', 'latin1').copy(bytes, 0);
  bytes.writeUInt16BE(4096, 16);
  bytes[18] = version;
  bytes[19] = version;
  return bytes;
}

test('rejects invalid options before touching the source file', async () => {
  const id = Array.from({ length: 63 }, (_, i) => (i === 0 ? 'a' : 'b')).join('');
  const manyTables = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`t${i}`, tables.runs]));
  const manyColumns = {
    runs: {
      sql: tables.runs.sql,
      columns: Array.from({ length: 65 }, (_, i) => ({ name: `c${i}`, type: 'VARCHAR' })),
    },
  };
  const cases = [
    ['null options', null],
    ['array options', []],
    ['unknown option', validOptions({ extra: true })],
    ['missing file', { ...validOptions(), file: undefined }],
    ['empty file', validOptions({ file: '' })],
    ['non-string file', validOptions({ file: 7 })],
    ['missing connection', validOptions({ connection: null })],
    ['connection without run', validOptions({ connection: { prepare() {} } })],
    ['connection without prepare', validOptions({ connection: { run() {} } })],
    ['empty workspace', validOptions({ workspace_id: '' })],
    ['long workspace', validOptions({ workspace_id: 'w'.repeat(129) })],
    ['non-string workspace', validOptions({ workspace_id: 1 })],
    ['missing marker', validOptions({ marker: undefined })],
    ['marker without sql', validOptions({ marker: {} })],
    ['marker sql not string', validOptions({ marker: { sql: 1 } })],
    ['marker extra field', validOptions({ marker: { ...marker, extra: 1 } })],
    ['no tables', validOptions({ tables: {} })],
    ['tables not object', validOptions({ tables: [] })],
    ['too many tables', validOptions({ tables: manyTables })],
    ['invalid table name uppercase', validOptions({ tables: { Runs: tables.runs } })],
    ['invalid table name digit', validOptions({ tables: { '1runs': tables.runs } })],
    ['invalid table name dash', validOptions({ tables: { 'bad-name': tables.runs } })],
    ['too long table name', validOptions({ tables: { [id + 'c']: tables.runs } })],
    ['table sql not string', validOptions({ tables: { runs: { ...tables.runs, sql: 1 } } })],
    ['table extra field', validOptions({ tables: { runs: { ...tables.runs, extra: 1 } } })],
    ['no columns', validOptions({ tables: { runs: { sql: tables.runs.sql, columns: [] } } })],
    ['too many columns', validOptions({ tables: manyColumns })],
    ['invalid column name', validOptions({
      tables: { runs: { sql: tables.runs.sql, columns: [{ name: 'Bad', type: 'VARCHAR' }] } },
    })],
    ['duplicate column names', validOptions({
      tables: {
        runs: {
          sql: tables.runs.sql,
          columns: [{ name: 'id', type: 'VARCHAR' }, { name: 'id', type: 'BIGINT' }],
        },
      },
    })],
    ['column extra field', validOptions({
      tables: {
        runs: { sql: tables.runs.sql, columns: [{ name: 'id', type: 'VARCHAR', extra: 1 }] },
      },
    })],
    ['unsupported type', validOptions({
      tables: { runs: { sql: tables.runs.sql, columns: [{ name: 'id', type: 'FLOAT' }] } },
    })],
    ['precision zero', validOptions({
      tables: { runs: { sql: tables.runs.sql, columns: [{ name: 'id', type: 'DECIMAL(0,1)' }] } },
    })],
    ['precision too large', validOptions({
      tables: { runs: { sql: tables.runs.sql, columns: [{ name: 'id', type: 'DECIMAL(39,1)' }] } },
    })],
    ['scale above precision', validOptions({
      tables: { runs: { sql: tables.runs.sql, columns: [{ name: 'id', type: 'DECIMAL(9,10)' }] } },
    })],
    ['decimal spacing', validOptions({
      tables: { runs: { sql: tables.runs.sql, columns: [{ name: 'id', type: 'DECIMAL(9, 8)' }] } },
    })],
    ['limits not object', validOptions({ limits: [] })],
    ['zero max_rows', validOptions({ limits: { max_rows: 0 } })],
    ['negative max_bytes', validOptions({ limits: { max_bytes: -1 } })],
    ['fractional max_rows', validOptions({ limits: { max_rows: 1.5 } })],
    ['unknown limit', validOptions({ limits: { max_columns: 1 } })],
  ];
  for (const [label, options] of cases) {
    await assert.rejects(stageAkidbSSnapshot(options), error => {
      assert.equal(error.code, 'INVALID_REQUEST', label);
      return true;
    });
  }

  await rejected(stageAkidbSSnapshot(validOptions({
    tables: { runs: { sql: tables.runs.sql, columns: [{ name: 'id', type: 'DECIMAL(38,38)' }] } },
  })), 'INVALID_SOURCE');
  await rejected(stageAkidbSSnapshot(validOptions({ limits: { max_rows: 1, max_bytes: 1 } })), 'INVALID_SOURCE');
});

test('rejects unreadable paths with invalid source', async () => {
  await withTempDir(async directory => {
    await rejected(stageAkidbSSnapshot(validOptions({ file: join(directory, 'missing.db') })), 'INVALID_SOURCE');
    await rejected(stageAkidbSSnapshot(validOptions({ file: directory })), 'INVALID_SOURCE');
  });
});

test('requires the SQLite magic and rollback-journal header versions', async () => {
  await withTempDir(async directory => {
    const garbage = join(directory, 'garbage.db');
    await writeFile(garbage, Buffer.alloc(100, 0x5a));
    await rejected(stageAkidbSSnapshot(validOptions({ file: garbage })), 'INVALID_SOURCE');

    const walHeader = join(directory, 'wal-header.db');
    await writeFile(walHeader, headerBytes(2));
    await rejected(stageAkidbSSnapshot(validOptions({ file: walHeader })), 'INVALID_SOURCE');

    const mixed = join(directory, 'mixed-header.db');
    const bytes = headerBytes(1);
    bytes[19] = 2;
    await writeFile(mixed, bytes);
    await rejected(stageAkidbSSnapshot(validOptions({ file: mixed })), 'INVALID_SOURCE');

    const short = join(directory, 'short.db');
    await writeFile(short, headerBytes(1).subarray(0, 40));
    await rejected(stageAkidbSSnapshot(validOptions({ file: short })), 'INVALID_SOURCE');

    const headerOnly = join(directory, 'header-only.db');
    await writeFile(headerOnly, headerBytes(1));
    await rejected(stageAkidbSSnapshot(validOptions({ file: headerOnly })), 'INVALID_SOURCE');
  });
});

test('rejects any journal, WAL or shared-memory sidecar', async () => {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    await withTempDir(async directory => {
      const file = join(directory, 'source.db');
      await writeFile(file, headerBytes(1));
      await writeFile(file + suffix, Buffer.alloc(0));
      await rejected(stageAkidbSSnapshot(validOptions({ file })), 'INVALID_SOURCE');
    });
  }
});

test('sqlCode blanks literals, quoted names and comments without moving positions', async () => {
  const { sqlCode } = await import('../src/source-akidb-s.mjs');
  const sql = `SELECT 'it''s; x', "a;b", [c;d], \`e;f\` -- g;h\n/* i;j */ FROM t WHERE w = ?1;`;
  const code = sqlCode(sql);
  assert.equal(code.length, sql.length);
  assert.equal(code.indexOf(';'), sql.length - 1);
  assert.match(code, /^SELECT\s+,\s+,\s+,\s+\s+FROM t WHERE w = \?1;$/);
  for (const broken of ["SELECT 'open", 'SELECT "open', 'SELECT [open', 'SELECT 1 /* open']) {
    assert.throws(() => sqlCode(broken), { code: 'INVALID_REQUEST' });
  }
});
