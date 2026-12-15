// Licensed under the Apache License, Version 2.0.

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Match the AX BI chart owner's per-instance limits for direct reads.
export const limits = {
  threads: '2', memory_limit: '128MiB', temp_directory: '', max_temp_directory_size: '0B',
  enable_external_access: 'false', autoload_known_extensions: 'false',
  autoinstall_known_extensions: 'false', lock_configuration: 'true',
};

export function loadEngine(axBi = false) {
  if (axBi && !process.env.AX_BI_ROOT) throw new Error('Set AX_BI_ROOT to a built AX BI checkout');
  const require = createRequire(axBi
    ? resolve(process.env.AX_BI_ROOT, 'ax-services/package.json') : import.meta.url);
  const api = require('@duckdb/node-api');
  const versions = { duckdb: api.version(), node_api: require('@duckdb/node-api/package.json').version };
  if (!axBi) return { api, versions };

  const { tableFromIPC } = require('apache-arrow');
  const { LocalDuckDbOwner } = require('./dist/native/localDuckDbOwner.js');
  versions.arrow = require('./node_modules/apache-arrow/package.json').version;
  return { api, versions, tableFromIPC, LocalDuckDbOwner };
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

export async function withDirect({ api }, path, run) {
  const db = await api.DuckDBInstance.create(path, { ...limits, access_mode: 'READ_ONLY' });
  try {
    const connection = await db.connect();
    try {
      return await run(async (sql, bindings, signal) => {
        signal?.throwIfAborted();
        const interrupt = () => connection.interrupt();
        signal?.addEventListener('abort', interrupt, { once: true });
        try {
          const result = await connection.run(sql, bindings);
          try {
            return await result.getRowObjects();
          } finally {
            result.closeSync();
          }
        } finally {
          signal?.removeEventListener('abort', interrupt);
        }
      });
    } finally {
      connection.closeSync();
    }
  } finally {
    db.closeSync();
  }
}

export async function withOwner({ LocalDuckDbOwner, tableFromIPC }, path, run) {
  const owner = await LocalDuckDbOwner.open(path);
  try {
    return await run(async (sql, bindings, signal) => {
      const { ipc } = await owner.executeRead(sql, bindings, signal, 'chart-v1');
      return Array.from(tableFromIPC(ipc), row => row.toJSON());
    });
  } finally {
    await owner.close();
  }
}
