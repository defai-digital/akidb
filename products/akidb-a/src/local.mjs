// Licensed under the Apache License, Version 2.0.

import { AnalysisError, check } from './contract.mjs';

// The CLI and the direct qualification route share the same read-only owner.
// One connection per invocation. Never recycle it while a read is draining.
export const limits = Object.freeze({
  threads: '2', memory_limit: '128MiB', temp_directory: '', max_temp_directory_size: '0B',
  enable_external_access: 'false', autoload_known_extensions: 'false',
  autoinstall_known_extensions: 'false', lock_configuration: 'true',
});

// An interrupt issued while preparing a statement can arrive before there is
// an active query. Check the signal again before starting the SDK's single
// statement, then keep the pending query alive until the native worker exits.
async function runCancellable(connection, sql, bindings, signal) {
  const statement = await connection.prepare(sql);
  try {
    signal.throwIfAborted();
    if (bindings) statement.bind(bindings);
    const pending = statement.start();
    try {
      return await pending.getResult();
    } finally {
      pending.closeSync();
    }
  } finally {
    statement.destroySync();
  }
}

async function query(connection, sql, bindings, signal) {
  signal?.throwIfAborted();
  const interrupt = () => connection.interrupt();
  signal?.addEventListener('abort', interrupt, { once: true });
  try {
    const result = signal ? await runCancellable(connection, sql, bindings, signal) :
      await connection.run(sql, bindings);
    try {
      signal?.throwIfAborted();
      const rows = await result.getRowObjects();
      signal?.throwIfAborted();
      return rows;
    } finally {
      result.closeSync();
    }
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener('abort', interrupt);
  }
}

export async function withLocalRead({ api }, path, run) {
  let database;
  try {
    database = await api.DuckDBInstance.create(path, { ...limits, access_mode: 'READ_ONLY' });
  } catch {
    throw new AnalysisError('INVALID_SOURCE');
  }
  try {
    const connection = await database.connect();
    let pending;
    try {
      return await run((sql, bindings, signal) => {
        check(!pending, 'OWNER_BUSY');
        pending = query(connection, sql, bindings, signal).finally(() => { pending = undefined; });
        return pending;
      });
    } finally {
      // An SDK deadline can fire before the native interrupt is acknowledged.
      await pending?.catch(() => {});
      connection.closeSync();
    }
  } finally {
    database.closeSync();
  }
}
