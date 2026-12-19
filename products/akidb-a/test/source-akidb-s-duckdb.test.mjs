// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { link as hardLink, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { analyzeRuns, stageAkidbSSnapshot } from '../index.mjs';
import { copySource } from '../src/source-akidb-s.mjs';
import { loadEngine, withDirect, withFixture } from './support/duckdb.mjs';
import { expected, host, request } from './support/runs.mjs';

const engine = loadEngine();

const unusedConnection = {
  run() { throw new Error('DuckDB run should not be called'); },
  prepare() { throw new Error('DuckDB prepare should not be called'); },
};

const markerSql = `SELECT cutoff_revision, coverage_start, coverage_end_exclusive, observed_ms
  FROM report_marker WHERE workspace = ?1`;

const runsTable = {
  sql: `SELECT workspace_id, run_id, revision, agent_id, model_id, completed_at, outcome
    FROM runs WHERE workspace_id = ?1 ORDER BY run_id, revision`,
  columns: [
    { name: 'workspace_id', type: 'VARCHAR' },
    { name: 'run_id', type: 'VARCHAR' },
    { name: 'revision', type: 'BIGINT' },
    { name: 'agent_id', type: 'VARCHAR' },
    { name: 'model_id', type: 'VARCHAR' },
    { name: 'completed_at', type: 'TIMESTAMP' },
    { name: 'outcome', type: 'VARCHAR' },
  ],
};

const observedMs = 1_796_086_800_000;
const cedarMarker = {
  workspace: 'cedar', coverage_start: '2026-11-01', coverage_end_exclusive: '2026-12-01',
  observed_ms: observedMs, cutoff_revision: 8,
};
const largeMarker = {
  workspace: 'large', coverage_start: '2026-11-01', coverage_end_exclusive: '2026-12-01',
  observed_ms: observedMs, cutoff_revision: 9007199254740993n,
};

const runsRows = [
  ...Array.from({ length: 9 }, (_, index) =>
    ['cedar', String(index + 2), 1, 'ops', 'B', '2026-11-02', 'failed']),
  ['cedar', '1', 1, 'ops', 'A', '2026-11-01', 'succeeded'],
  ['cedar', '2', 2, 'ops', 'B', '2026-11-30 23:59:59.999999', 'succeeded'],
  ['cedar', '2', 2, 'ops', 'B', '2026-11-30 23:59:59.999999', 'succeeded'],
  ['cedar', '3', 9, 'ops', 'A', '2026-11-02', 'succeeded'],
  ['cedar', '4', 9, 'ops', 'B', '2026-11-02', 'succeeded'],
  ['cedar', '4', 9, 'ops', 'B', '2026-11-02', 'failed'],
  ['cedar', '11', 1, 'ops', 'B', '2026-11-02', 'succeeded'],
  ['cedar', '11', 2, 'ops', 'B', null, 'running'],
  ['cedar', '12', 2, 'ops', 'B', '2026-12-01', 'failed'],
  ['cedar', '12', 1, 'ops', 'B', '2026-11-02', 'succeeded'],
  ['cedar', '13', 1, 'ops', 'B', '2026-10-31 23:59:59.999999', 'succeeded'],
  ['cedar', '14', 1, 'ops', 'B', '2026-11-02', 'SUCCEEDED'],
  ['cedar', '15', 1, 'ops', null, null, null],
  ['CEDAR', '1', 3, 'private', 'foreign', '2026-11-02', 'failed'],
  ['other', '1', 2, 'ops', 'B', '2026-11-02', 'failed'],
  ['other', '1', 2, 'ops', 'A', '2026-11-02', 'failed'],
  ['other', '1', 3, 'ops', 'B', '2026-11-02', 'succeeded'],
  ['conflict', 'r', 2, 'x', null, '2026-09-01', 'failed'],
  ['conflict', 'r', 2, 'x', 'A', '2026-09-01', 'failed'],
  ['conflict', 'r', 3, 'x', 'A', null, 'running'],
  ['empty', '1', 1, 'ops', 'A', null, 'running'],
  ['missing-time', '1', 1, 'ops', 'A', null, 'failed'],
  ['missing-revision', '1', null, 'ops', 'A', null, 'running'],
  ['missing-run', null, 1, 'ops', 'A', null, 'running'],
  ['nulls', 'a', 1, null, null, '2026-11-02', 'succeeded'],
  ['nulls', 'A', 1, null, 'a', '2026-11-02', 'failed'],
  ['nulls', 'b', 1, 'ops', 'A', '2026-11-02', 'failed'],
  ['large', '1', 9007199254740992n, 'ops', 'B', '2026-11-02', 'failed'],
  ['large', '1', 9007199254740993n, 'ops', 'A', '2026-11-02', 'succeeded'],
  ['large', '1', 9007199254740994n, 'ops', 'B', '2026-11-02', 'failed'],
];

const cedarRowCount = runsRows.filter(row => row[0] === 'cedar').length;

function createSource(file, {
  runs = runsRows,
  markers = [cedarMarker, largeMarker],
  journalMode = 'DELETE',
  extra = null,
} = {}) {
  const database = new DatabaseSync(file);
  try {
    database.exec(`PRAGMA journal_mode=${journalMode};`);
    database.exec(`
      CREATE TABLE report_marker(
        workspace TEXT,
        coverage_start TEXT NOT NULL,
        coverage_end_exclusive TEXT NOT NULL,
        observed_ms INTEGER NOT NULL,
        cutoff_revision INTEGER NOT NULL
      );
      CREATE TABLE runs(
        workspace_id TEXT,
        run_id TEXT,
        revision INTEGER,
        agent_id TEXT,
        model_id TEXT,
        completed_at TEXT,
        outcome TEXT
      );
    `);
    const insertMarker = database.prepare('INSERT INTO report_marker VALUES (?, ?, ?, ?, ?)');
    const insertRun = database.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?)');
    try {
      for (const marker of markers) {
        insertMarker.run(marker.workspace, marker.coverage_start, marker.coverage_end_exclusive,
          marker.observed_ms, marker.cutoff_revision);
      }
      for (const row of runs) insertRun.run(...row);
      if (extra) extra(database);
    } finally {
      insertMarker.close?.();
      insertRun.close?.();
    }
  } finally {
    database.close();
  }
  return file;
}

function stageOptions(file, overrides = {}) {
  return {
    file,
    connection: unusedConnection,
    workspace_id: 'cedar',
    marker: { sql: markerSql },
    tables: { agent_runs: runsTable },
    ...overrides,
  };
}

async function withTempDir(run) {
  const directory = await mkdtemp(join(tmpdir(), 'akidb-a-source-'));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function sha256(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

async function duckExec(connection, sql) {
  const result = await connection.run(sql);
  result.closeSync();
}

test('stages an offline AkiDB-S backup and drives analyzeRuns through grant.snapshot', async () => {
  await withTempDir(async directory => {
    const source = createSource(join(directory, 'snapshot.sqlite'));
    const digest = await sha256(source);
    let staged;
    const outcome = await withFixture(engine, async connection => {
      staged = await stageAkidbSSnapshot(stageOptions(source, { connection }));
    }, file => withDirect(engine, file, async read => {
      const chart = await analyzeRuns(request, host(read, { snapshot: staged.snapshot }));
      const total = await read('SELECT count(*) AS n FROM main.agent_runs');
      const others = await read(
        'SELECT count(*) AS n FROM main.agent_runs WHERE workspace_id = ?::VARCHAR', ['other']);
      return { chart, total: total[0].n, others: others[0].n };
    }));

    assert.deepEqual(outcome.chart.rows, expected);
    assert.equal(outcome.chart.source.cutoff_revision, '8');
    assert.equal(outcome.chart.source.snapshot_id, staged.snapshot.id);
    assert.equal(outcome.total, BigInt(cedarRowCount));
    assert.equal(outcome.others, 0n);
    assert.ok(cedarRowCount < runsRows.length);
    assert.deepEqual(staged.tables, { agent_runs: BigInt(cedarRowCount) });
    assert.equal(staged.source_sha256, digest);
    assert.equal(staged.snapshot.id, `akidb-s/sha256:${digest}`);
    assert.equal(staged.snapshot.cutoff_revision, 8n);
    assert.equal(staged.snapshot.complete, true);
    assert.equal(staged.snapshot.observed_at, new Date(observedMs).toISOString());
    assert.deepEqual(staged.snapshot.coverage, {
      start: '2026-11-01', end_exclusive: '2026-12-01', timezone: 'UTC',
    });
  });
});

test('stages 64-bit revisions above 2^53 without losing them', async () => {
  await withTempDir(async directory => {
    const source = createSource(join(directory, 'snapshot.sqlite'));
    let staged;
    const outcome = await withFixture(engine, async connection => {
      staged = await stageAkidbSSnapshot(stageOptions(source, { connection, workspace_id: 'large' }));
    }, file => withDirect(engine, file, async read => {
      const revisions = await read('SELECT revision FROM main.agent_runs ORDER BY revision');
      const chart = await analyzeRuns(request,
        host(read, { workspace_id: 'large', snapshot: staged.snapshot }));
      return { revisions: revisions.map(row => row.revision), chart };
    }));

    assert.equal(staged.tables.agent_runs, 3n);
    assert.equal(staged.snapshot.cutoff_revision, 9007199254740993n);
    assert.deepEqual(outcome.revisions, [9007199254740992n, 9007199254740993n, 9007199254740994n]);
    assert.deepEqual(outcome.chart.rows, [expected[0]]);
    assert.equal(outcome.chart.source.cutoff_revision, '9007199254740993');
  });
});

test('stages DATE, BOOLEAN and DECIMAL columns through their casts', async () => {
  await withTempDir(async directory => {
    const source = createSource(join(directory, 'typed.sqlite'), {
      runs: [],
      markers: [cedarMarker],
      extra(database) {
        database.exec(`
          CREATE TABLE typed(id INTEGER, flag INTEGER, amount TEXT, day TEXT, ts TEXT);
          INSERT INTO typed VALUES
            (1, 1, '0.50000000', '2026-11-02', '2026-11-30 23:59:59.999999'),
            (2, 0, NULL, NULL, NULL);
        `);
      },
    });
    const typedTable = {
      sql: 'SELECT id, flag, amount, day, ts FROM typed WHERE ?1 IS NOT NULL ORDER BY id',
      columns: [
        { name: 'id', type: 'BIGINT' },
        { name: 'flag', type: 'BOOLEAN' },
        { name: 'amount', type: 'DECIMAL(9,8)' },
        { name: 'day', type: 'DATE' },
        { name: 'ts', type: 'TIMESTAMP' },
      ],
    };
    let staged;
    const rows = await withFixture(engine, async connection => {
      staged = await stageAkidbSSnapshot(stageOptions(source, {
        connection, tables: { typed: typedTable },
      }));
    }, file => withDirect(engine, file, async read => read(`
      SELECT id, flag, CAST(amount AS VARCHAR) AS amount, CAST(day AS VARCHAR) AS day,
             CAST(ts AS VARCHAR) AS ts
      FROM main.typed ORDER BY id
    `)));

    assert.deepEqual(staged.tables, { typed: 2n });
    assert.deepEqual(rows, [
      { id: 1n, flag: true, amount: '0.50000000', day: '2026-11-02', ts: '2026-11-30 23:59:59.999999' },
      { id: 2n, flag: false, amount: null, day: null, ts: null },
    ]);
  });
});

test('rejects values that SQLite stored with a different type than declared', async () => {
  await withTempDir(async directory => {
    const cases = [
      ['flag', 'BOOLEAN', '2'],
      ['flag', 'BOOLEAN', '0.5'],
      ['flag', 'BOOLEAN', '1.0'],
      ['flag', 'BOOLEAN', "'TRUE'"],
      ['flag', 'BOOLEAN', "'1'"],
      ['id', 'BIGINT', '1.5'],
      ['id', 'BIGINT', "'7'"],
      ['label', 'VARCHAR', '42'],
      ['label', 'VARCHAR', "x'00'"],
      ['day', 'DATE', '20261102'],
      ['day', 'DATE', "'2026-11-02 12:34:00'"],
      ['ts', 'TIMESTAMP', "'2026-11-02 12:34'"],
      ['amount', 'DECIMAL(9,8)', "'0.123456789'"],
      ['amount', 'DECIMAL(9,8)', "'10.5'"],
      ['amount', 'DECIMAL(9,8)', "'1e-3'"],
    ];
    for (const [index, [name, type, literal]] of cases.entries()) {
      const source = createSource(join(directory, `mistyped-${index}.sqlite`), {
        runs: [],
        markers: [cedarMarker],
        extra(database) {
          database.exec(`CREATE TABLE mistyped(${name}); INSERT INTO mistyped VALUES (${literal});`);
        },
      });
      const tables = await withFixture(engine, async connection => {
        await assert.rejects(stageAkidbSSnapshot(stageOptions(source, {
          connection,
          tables: { mistyped: { sql: `SELECT ${name} FROM mistyped WHERE ?1 IS NOT NULL`, columns: [{ name, type }] } },
        })), { code: 'INVALID_SOURCE' }, `${type} ${literal}`);
      }, file => withDirect(engine, file, read =>
        read("SELECT table_name FROM duckdb_tables() WHERE table_name = 'mistyped'")));
      assert.deepEqual(tables, []);
    }
  });
});

test('rejects observation times past year 9999', async () => {
  await withTempDir(async directory => {
    const source = createSource(join(directory, 'future.sqlite'), {
      markers: [{ ...cedarMarker, observed_ms: 253402300800000 }],
    });
    await assert.rejects(stageAkidbSSnapshot(stageOptions(source)), { code: 'INCOMPLETE_SOURCE' });
  });
});

test('rejects WAL-mode databases with sidecars and WAL headers', async () => {
  await withTempDir(async directory => {
    const file = join(directory, 'wal.sqlite');
    const database = new DatabaseSync(file);
    try {
      const mode = database.prepare('PRAGMA journal_mode=WAL').get();
      assert.equal(mode.journal_mode, 'wal');
      database.exec('CREATE TABLE runs(id INTEGER); INSERT INTO runs VALUES (1)');
      assert.ok(existsSync(file + '-wal') || existsSync(file + '-shm'));
      await assert.rejects(stageAkidbSSnapshot(stageOptions(file)), { code: 'INVALID_SOURCE' });
    } finally {
      database.close();
    }
    const header = await readFile(file);
    assert.equal(header[18], 2);
    assert.equal(header[19], 2);
    await assert.rejects(stageAkidbSSnapshot(stageOptions(file)), { code: 'INVALID_SOURCE' });
  });
});

test('rejects symlinks and hard-linked source files', async () => {
  await withTempDir(async directory => {
    const source = createSource(join(directory, 'source.sqlite'), { runs: [] });
    const symlinkPath = join(directory, 'symlink.sqlite');
    await symlink(source, symlinkPath);
    await assert.rejects(stageAkidbSSnapshot(stageOptions(symlinkPath)), { code: 'INVALID_SOURCE' });

    const hardLinkPath = join(directory, 'hard.sqlite');
    await hardLink(source, hardLinkPath);
    await assert.rejects(stageAkidbSSnapshot(stageOptions(hardLinkPath)), { code: 'INVALID_SOURCE' });
  });
});

test('stages the bytes it copied, even if the source changes afterwards', async () => {
  await withTempDir(async directory => {
    const source = createSource(join(directory, 'source.sqlite'));
    const original = await sha256(source);
    let staged;
    const tables = await withFixture(engine, async connection => {
      let mutated = false;
      const hooked = {
        run(sql, bindings) {
          if (!mutated) {
            mutated = true;
            appendFileSync(source, 'tampered');
          }
          return connection.run(sql, bindings);
        },
        prepare(sql) {
          return connection.prepare(sql);
        },
      };
      staged = await stageAkidbSSnapshot(stageOptions(source, { connection: hooked }));
    }, file => withDirect(engine, file, async read =>
      read("SELECT count(*) AS n FROM duckdb_tables() WHERE table_name = 'agent_runs'")));

    // The ID names the bytes that were read, not the file as it is now.
    assert.equal(staged.snapshot.id, `akidb-s/sha256:${original}`);
    assert.notEqual(await sha256(source), original);
    assert.equal(tables[0].n, 1n);
  });
});

test('rejects a source written while it is being copied and removes the copy', async () => {
  await withTempDir(async directory => {
    const source = createSource(join(directory, 'source.sqlite'));
    await assert.rejects(copySource(source, {
      afterCopy() {
        appendFileSync(source, 'tampered');
      },
    }), { code: 'INVALID_SOURCE' });
    const clean = createSource(join(directory, 'clean.sqlite'));
    const copied = await copySource(clean);
    assert.equal(copied.sha256, await sha256(clean));
    assert.equal(await sha256(copied.copy), copied.sha256);
    await rm(copied.directory, { recursive: true, force: true });
  });
});

test('rejects a source with an AkiDB-S logical log beside it', async () => {
  await withTempDir(async directory => {
    const source = createSource(join(directory, 'source.sqlite'));
    writeFileSync(source + '-log', '');
    await assert.rejects(stageAkidbSSnapshot(stageOptions(source)), { code: 'INVALID_SOURCE' });
  });
});

test('requires exactly one valid marker row and an intact database', async () => {
  await withTempDir(async directory => {
    const zero = createSource(join(directory, 'zero.sqlite'), { runs: [], markers: [] });
    await assert.rejects(stageAkidbSSnapshot(stageOptions(zero)), { code: 'INCOMPLETE_SOURCE' });

    const two = createSource(join(directory, 'two.sqlite'), {
      runs: [],
      markers: [cedarMarker, { ...cedarMarker, observed_ms: observedMs + 1 }],
    });
    await assert.rejects(stageAkidbSSnapshot(stageOptions(two)), { code: 'INCOMPLETE_SOURCE' });

    const corrupt = createSource(join(directory, 'corrupt.sqlite'), { runs: [], markers: [cedarMarker] });
    const bytes = await readFile(corrupt);
    bytes.fill(0xff, 100);
    await writeFile(corrupt, bytes);
    await assert.rejects(stageAkidbSSnapshot(stageOptions(corrupt)), { code: 'INVALID_SOURCE' });
  });
});

test('rejects invalid marker values as incomplete source', async () => {
  await withTempDir(async directory => {
    const cases = [
      { cutoff_revision: -1 },
      { cutoff_revision: 1.5 },
      { observed_ms: -1 },
      { observed_ms: 9007199254740992n },
      { coverage_start: '2026-13-01' },
      { coverage_end_exclusive: '2026-11-01' },
    ];
    for (const [index, change] of cases.entries()) {
      const source = createSource(join(directory, `bad-marker-${index}.sqlite`), {
        runs: [],
        markers: [{ ...cedarMarker, ...change }],
      });
      await assert.rejects(stageAkidbSSnapshot(stageOptions(source)), { code: 'INCOMPLETE_SOURCE' });
    }
    const wrongColumns = createSource(join(directory, 'wrong-marker.sqlite'), {
      runs: [],
      markers: [cedarMarker],
    });
    await assert.rejects(stageAkidbSSnapshot(stageOptions(wrongColumns, {
      marker: { sql: 'SELECT workspace, observed_ms, cutoff_revision, coverage_start FROM report_marker WHERE workspace = ?1' },
    })), { code: 'INCOMPLETE_SOURCE' });
  });
});

test('rejects write and multi-statement SQL without changing the source file', async () => {
  await withTempDir(async directory => {
    const source = createSource(join(directory, 'source.sqlite'), { runs: [] });
    const before = await sha256(source);
    const changes = [
      { tables: { agent_runs: { ...runsTable, sql: 'DELETE FROM runs' } } },
      { tables: { agent_runs: { ...runsTable, sql: `${runsTable.sql}; DELETE FROM runs` } } },
      { marker: { sql: 'DELETE FROM report_marker' } },
      // A CTE can lead into a write; it is refused before SQLite sees it.
      { tables: { agent_runs: { ...runsTable, sql: 'WITH d AS (SELECT 1 WHERE ?1 IS NOT NULL) DELETE FROM runs' } } },
      { tables: { agent_runs: { ...runsTable, sql: `${runsTable.sql}; -- trailing\n SELECT 1` } } },
      // ?1 inside a string literal binds nothing.
      { tables: { agent_runs: { ...runsTable, sql: runsTable.sql.replace('= ?1', "= '?1'") } } },
      { tables: { agent_runs: { ...runsTable, sql: `${runsTable.sql} /* unterminated` } } },
    ];
    for (const change of changes) {
      await assert.rejects(stageAkidbSSnapshot(stageOptions(source, change)), { code: 'INVALID_REQUEST' });
      assert.equal(await sha256(source), before);
    }
  });
});

test('a registered query must bind the workspace and decimals must be exact', async () => {
  await withTempDir(async directory => {
    const source = createSource(join(directory, 'source.sqlite'));
    const unbound = { ...runsTable, sql: 'SELECT workspace_id, run_id, revision, agent_id, model_id, completed_at, outcome FROM runs ORDER BY run_id' };
    // SQL that never uses ?1 is refused before the source is read.
    await assert.rejects(stageAkidbSSnapshot(stageOptions(source, { tables: { agent_runs: unbound } })),
      { code: 'INVALID_REQUEST' });
    await assert.rejects(stageAkidbSSnapshot(stageOptions(source, {
      marker: { sql: "SELECT cutoff_revision, coverage_start, coverage_end_exclusive, observed_ms FROM report_marker WHERE workspace = 'cedar'" },
    })), { code: 'INVALID_REQUEST' });
    const real = {
      sql: 'SELECT 0.1 + 0.2 AS amount WHERE ?1 IS NOT NULL',
      columns: [{ name: 'amount', type: 'DECIMAL(9,8)' }],
    };
    const tables = await withFixture(engine, async connection => {
      await assert.rejects(stageAkidbSSnapshot(stageOptions(source, { connection, tables: { amounts: real } })),
        { code: 'INVALID_SOURCE' });
    }, file => withDirect(engine, file, read =>
      read("SELECT table_name FROM duckdb_tables() WHERE table_name = 'amounts'")));
    assert.deepEqual(tables, []);
  });
});

test('accepts semicolons, keywords and CASE ... END inside literals and comments', async () => {
  await withTempDir(async directory => {
    const source = createSource(join(directory, 'source.sqlite'));
    const sql = `SELECT workspace_id, run_id, revision, agent_id, model_id, completed_at,
        CASE WHEN outcome = 'a;b' THEN 'delete; update' ELSE replace(outcome, 'x', 'x') END AS outcome
      FROM runs -- ; DELETE FROM runs
      WHERE workspace_id = ?1 /* ; drop */ ORDER BY run_id, revision;`;
    let staged;
    await withFixture(engine, async connection => {
      staged = await stageAkidbSSnapshot(stageOptions(source, {
        connection, tables: { agent_runs: { ...runsTable, sql } },
      }));
    }, () => undefined);
    assert.ok(staged.tables.agent_runs > 0n);
  });
});

test('enforces max_rows and max_bytes without leaving a DuckDB table', async () => {
  await withTempDir(async directory => {
    const source = createSource(join(directory, 'source.sqlite'));
    for (const limits of [{ max_rows: 5 }, { max_bytes: 8 }]) {
      let failure;
      const tables = await withFixture(engine, async connection => {
        try {
          await stageAkidbSSnapshot(stageOptions(source, { connection, limits }));
        } catch (error) {
          failure = error;
        }
      }, file => withDirect(engine, file, async read =>
        read("SELECT table_name FROM duckdb_tables() WHERE table_name = 'agent_runs'")));
      assert.equal(failure?.code, 'LIMIT_EXCEEDED');
      assert.deepEqual(tables, []);
    }
  });
});

test('requires SELECT column names to match the declaration in order', async () => {
  await withTempDir(async directory => {
    const source = createSource(join(directory, 'source.sqlite'));
    const wrongName = runsTable.columns.map((column, index) =>
      index === 1 ? { ...column, name: 'run' } : column);
    const swapped = [...runsTable.columns];
    [swapped[1], swapped[2]] = [swapped[2], swapped[1]];
    const extra = [...runsTable.columns, { name: 'extra', type: 'VARCHAR' }];
    for (const columns of [wrongName, swapped, extra]) {
      await assert.rejects(stageAkidbSSnapshot(stageOptions(source, {
        tables: { agent_runs: { sql: runsTable.sql, columns } },
      })), { code: 'INVALID_SOURCE' });
    }
  });
});

test('rejects an existing DuckDB table and rolls back earlier tables', async () => {
  await withTempDir(async directory => {
    const source = createSource(join(directory, 'source.sqlite'));
    let failure;
    const outcome = await withFixture(engine, async connection => {
      await duckExec(connection, 'CREATE TABLE "agent_runs" ("keep" INTEGER)');
      await duckExec(connection, 'INSERT INTO "agent_runs" VALUES (7)');
      try {
        await stageAkidbSSnapshot(stageOptions(source, {
          connection,
          tables: { staged_first: runsTable, agent_runs: runsTable },
        }));
      } catch (error) {
        failure = error;
      }
    }, file => withDirect(engine, file, async read => ({
      keep: await read('SELECT keep FROM main.agent_runs ORDER BY keep'),
      first: await read("SELECT count(*) AS n FROM duckdb_tables() WHERE table_name = 'staged_first'"),
    })));

    assert.equal(failure?.code, 'INVALID_REQUEST');
    assert.deepEqual(outcome.keep, [{ keep: 7 }]);
    assert.equal(outcome.first[0].n, 0n);
  });
});
