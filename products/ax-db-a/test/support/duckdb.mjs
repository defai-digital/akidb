// Licensed under the Apache License, Version 2.0.

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { limits, withLocalRead as withDirect } from '../../src/local.mjs';

export { limits, withDirect };

// A consumer can preload its own reader for comparisons. Keep the reader and
// fixture on the same native DuckDB build, including in isolated load trials.
let reader;
export function registerReader(adapter) {
  if (reader) throw new Error('A comparison reader is already registered');
  if (typeof adapter?.api?.version !== 'function' || !adapter.nodeApiVersion ||
      typeof adapter.open !== 'function' || !adapter.label ||
      !Number.isInteger(adapter.concurrency) || adapter.concurrency < 1 || adapter.concurrency > 16 ||
      !adapter.preload) throw new TypeError('Invalid comparison reader');
  reader = Object.freeze({ ...adapter });
}

export function activeReader() {
  return reader ?? { label: 'direct DuckDB', open: withDirect, concurrency: 1 };
}

export function loadEngine() {
  const require = createRequire(import.meta.url);
  const api = reader?.api ?? require('@duckdb/node-api');
  const node_api = reader?.nodeApiVersion ?? require('@duckdb/node-api/package.json').version;
  const versions = { ...reader?.versions, duckdb: api.version(), node_api };
  const routes = { direct: withDirect };
  if (reader) routes.owner = reader.open;
  return { api, versions, routes };
}

export function readCases(engine) {
  const cases = [['DuckDB', engine, withDirect, 1]];
  if (reader) cases.push([reader.label, engine, reader.open, reader.concurrency]);
  return cases;
}

export async function withFixture({ api }, initialize, run) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'akidb-a-')));
  const path = join(directory, 'chart.duckdb');
  try {
    const seed = await api.DuckDBInstance.create(path, { threads: '1' });
    try {
      const connection = await seed.connect();
      try {
        if (typeof initialize === 'function') await initialize(connection);
        else (await connection.run(initialize)).closeSync();
      } finally {
        connection.closeSync();
      }
    } finally {
      seed.closeSync();
    }
    return await run(path);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

// A host-side transaction for rollup builds. Nothing is visible before commit.
export async function withWriter({ api }, path, run) {
  const database = await api.DuckDBInstance.create(path, { threads: '1' });
  const connection = await database.connect();
  const execute = async (sql, bindings = []) => {
    const result = await connection.run(sql, bindings);
    try { return await result.getRowObjects(); } finally { result.closeSync(); }
  };
  async function transaction(work) {
    await execute('BEGIN');
    try {
      const value = await work(execute);
      await execute('COMMIT');
      return value;
    } catch (error) {
      await execute('ROLLBACK');
      throw error;
    }
  }
  try {
    return await run({ execute, transaction });
  } finally {
    connection.closeSync();
    database.closeSync();
  }
}
