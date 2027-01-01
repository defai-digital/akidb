import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { compileCountRollup } from '../index.mjs';

test('AX BI owner returns authorized rollups with native typed Arrow side by side with separate queries', async () => {
  assert.ok(process.env.AX_BI_ROOT, 'Set AX_BI_ROOT to a built AX BI checkout');
  const services = resolve(process.env.AX_BI_ROOT, 'ax-bi-services');
  const require = createRequire(join(services, 'package.json'));
  const { DuckDBInstance } = require('@duckdb/node-api');
  const { tableFromIPC } = require('apache-arrow');
  const { LocalDuckDbOwner } = require('./dist/native/localDuckDbOwner.js');
  const { buildLocalDuckDbServer } = require('./dist/native/localDuckDbServer.js');
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'akidb-a-ax-bi-')));
  let server;
  try {
    const file = join(directory, 'analytics.duckdb');
    const seed = await DuckDBInstance.create(file);
    const connection = await seed.connect();
    try {
      (await connection.run(`
        CREATE TABLE fixture(workspace VARCHAR, region VARCHAR, channel VARCHAR, id BIGINT);
        INSERT INTO fixture VALUES
          ('team', 'East', 'web', 9007199254740993),
          ('team', 'East', NULL, 9007199254740994),
          ('team', 'West', 'web', 9007199254740995),
          ('team', 'wrong id', 'store', 9007199254740992),
          ('other', 'other workspace', 'web', 9007199254740996);
      `)).closeSync();
    } finally {
      connection.closeSync();
      seed.closeSync();
    }

    const token = 'test-token-for-akidb-a-ax-bi-owner';
    server = buildLocalDuckDbServer(await LocalDuckDbOwner.open(file), '47', token);
    await server.ready();

    const bindings = ['team', { i64: '9007199254740993' }];
    const sourceSql = 'SELECT region, channel FROM fixture WHERE workspace = ? AND id >= ?';
    const read = async (sql, queryBindings = bindings) => {
      const reply = await server.inject({
        method: 'POST',
        url: '/internal/local-duckdb/read',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/vnd.ax-bi.duckdb-read+json',
        },
        payload: { contractVersion: 'local-duckdb-read.v1', databaseId: '47', sql, bindings: queryBindings },
      });
      assert.equal(reply.statusCode, 200, reply.payload);
      assert.equal(reply.headers['content-type'], 'application/vnd.apache.arrow.stream');
      return tableFromIPC(reply.rawPayload);
    };
    const sql = compileCountRollup({
      sourceSql,
      dimensions: ['region', 'channel'],
      groupingSets: [['region', 'channel'], ['region'], []],
    });
    const result = await read(sql);
    const rows = table => {
      const serialized = [];
      for (let row = 0; row < table.numRows; row++) {
        serialized.push(JSON.stringify([
          table.getChild('region').get(row),
          table.getChild('channel').get(row),
          table.getChild('grouping_id').get(row).toString(),
          table.getChild('row_count').get(row).toString(),
        ]));
      }
      return serialized.sort();
    };
    for (const name of ['grouping_id', 'row_count']) {
      assert.equal(typeof result.getChild(name).get(0), 'bigint');
    }
    const baseline = [
      await read(`SELECT region, channel, 0::BIGINT AS grouping_id, count(*) AS row_count
                  FROM (${sourceSql}) GROUP BY region, channel`),
      await read(`SELECT region, NULL::VARCHAR AS channel, 1::BIGINT AS grouping_id, count(*) AS row_count
                  FROM (${sourceSql}) GROUP BY region`),
      await read(`SELECT NULL::VARCHAR AS region, NULL::VARCHAR AS channel, 3::BIGINT AS grouping_id,
                         count(*) AS row_count FROM (${sourceSql})`),
    ];
    assert.deepEqual(rows(result), baseline.flatMap(rows).sort());
    assert.ok(rows(result).includes('["East",null,"0","1"]'));
    assert.ok(rows(result).includes('["East",null,"1","2"]'));
    assert.ok(rows(result).includes('[null,null,"3","3"]'));
    assert.deepEqual(rows(await read(sql, ['missing', bindings[1]])), ['[null,null,"3","0"]']);
  } finally {
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
