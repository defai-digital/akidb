// Licensed under the Apache License, Version 2.0.

import { AnalysisError, check } from './contract.mjs';

// The CLI and the direct qualification route share the same read-only owner.
// One connection per invocation. Never recycle it while a read is draining.
export const limits = Object.freeze({
  threads: '2', memory_limit: '128MiB', temp_directory: '', max_temp_directory_size: '0B',
  enable_external_access: 'false', autoload_known_extensions: 'false',
  autoinstall_known_extensions: 'false', lock_configuration: 'true',
});

// Keep the two alternating aggregate and profile queries hot on a serial
// owner. The cache holds handles only. Every read still binds and executes.
const statementLimit = 2;

function discard(statements, sql) {
  const statement = statements.get(sql);
  statements.delete(sql);
  statement.destroySync();
}

function clear(statements) {
  for (const sql of statements.keys()) discard(statements, sql);
}

// An interrupt issued while preparing a statement can arrive before there is
// an active query. Check the signal again before starting the SDK's single
// statement, then keep the pending query alive until the native worker exits.
async function runCancellable({ connection, statements, select }, sql, bindings, signal) {
  const statement = await (statements.get(sql) ?? connection.prepare(sql));
  statements.delete(sql);
  try {
    signal.throwIfAborted();
    if (select === undefined || statement.statementType !== select) {
      clear(statements);
    } else if (typeof sql === 'string' && sql.length <= 16_384 && Array.isArray(bindings) &&
        bindings.length > 0 && bindings.length === statement.parameterCount) {
      if (statements.size === statementLimit) discard(statements, statements.keys().next().value);
      statements.set(sql, statement);
    }
    if (bindings) statement.bind(bindings);
    signal.throwIfAborted();
    const pending = statement.start();
    try {
      return await pending.getResult();
    } finally {
      pending.closeSync();
    }
  } finally {
    if (!statements.has(sql)) statement.destroySync();
  }
}

async function query(owner, sql, bindings, signal) {
  const { connection, statements } = owner;
  signal?.throwIfAborted();
  const interrupt = () => connection.interrupt();
  signal?.addEventListener('abort', interrupt, { once: true });
  try {
    // Direct calls can change connection state between SDK requests.
    if (!signal) clear(statements);
    const result = signal ? await runCancellable(owner, sql, bindings, signal) :
      await connection.run(sql, bindings);
    try {
      statements.get(sql)?.clearBindings();
      signal?.throwIfAborted();
      const rows = await result.getRowObjects();
      signal?.throwIfAborted();
      return rows;
    } finally {
      result.closeSync();
    }
  } catch (error) {
    clear(statements);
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
    const owner = { connection, statements: new Map(), select: api.StatementType?.SELECT };
    let pending;
    try {
      return await run((sql, bindings, signal) => {
        check(!pending, 'OWNER_BUSY');
        pending = query(owner, sql, bindings, signal).finally(() => { pending = undefined; });
        return pending;
      });
    } finally {
      // An SDK deadline can fire before the native interrupt is acknowledged.
      await pending?.catch(() => {});
      try {
        clear(owner.statements);
      } finally {
        connection.closeSync();
      }
    }
  } finally {
    database.closeSync();
  }
}
