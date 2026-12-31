// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';

const requested = ['io.total_bytes_read', 'query.total_rows_scanned', 'operator.rows_scanned',
  'system.peak_temp_dir_size'];
const collected = ['io.total_bytes_read', 'query.total_rows_scanned', 'system.peak_temp_dir_size'];

async function query(connection, sql, bindings, signal) {
  signal?.throwIfAborted();
  const interrupt = () => connection.interrupt();
  signal?.addEventListener('abort', interrupt, { once: true });
  try {
    const result = await connection.run(sql, bindings);
    try {
      signal?.throwIfAborted();
      return await result.getRowObjects();
    } finally { result.closeSync(); }
  } finally { signal?.removeEventListener('abort', interrupt); }
}

function counters(rows, complete) {
  const ids = new Set(rows.map(row => row.query_id));
  const meters = new Map(rows.map(row => [row.metric, row.counter]));
  const valid = rows.length === collected.length && ids.size === 1 && !ids.has(null) &&
    collected.every(name => typeof meters.get(name) === 'bigint');
  if (!valid && !complete) {
    return { complete, query_id: null, physical_read_bytes: null, rows_scanned: null, spill_bytes: null };
  }
  assert.ok(valid, 'Unavailable or ambiguous native scan telemetry');
  function meter(name) {
    const count = Number(meters.get(name));
    assert.ok(Number.isSafeInteger(count) && count >= 0, `Invalid metric ${name}`);
    return count;
  }
  const spill = meter('system.peak_temp_dir_size');
  assert.equal(spill, 0);
  return { complete, query_id: String(ids.values().next().value), physical_read_bytes: meter('io.total_bytes_read'),
    rows_scanned: meter('query.total_rows_scanned'), spill_bytes: spill };
}

// Only pass approved, single read statements. This wrapper measures execution and leaves authorization to the caller.
// The control connection is private and never executes model SQL.
export async function withMeasuredRead({ api, limits }, path, observe, work) {
  const db = await api.DuckDBInstance.create(path, { ...limits, access_mode: 'READ_ONLY', lock_configuration: 'false' });
  let control, reader, pending;
  try {
    control = await db.connect();
    reader = await db.connect();
    await query(control, "CALL enable_logging('Metrics', storage='memory')");
    await query(reader, `CALL enable_profiling([${requested.map(name => `'${name}'`).join(',')}], format='no_output')`);
    const [{ id }] = await query(reader, 'SELECT current_connection_id() AS id');
    await query(control, 'SET lock_configuration = true');
    const keys = [...Object.keys(limits), 'access_mode'];
    const [actual] = await query(control, `SELECT ${keys.map(k => `current_setting('${k}')::VARCHAR AS ${k}`).join(', ')}`);
    assert.deepEqual(actual, { ...limits, memory_limit: '128.0 MiB', max_temp_directory_size: '0 bytes', access_mode: 'read_only' });

    return await work((sql, bindings, signal) => {
      assert.equal(pending, undefined, 'Measured DuckDB reader is busy');
      signal?.throwIfAborted();
      pending = (async () => {
        await query(control, 'CALL truncate_duckdb_logs()');
        let result, failure;
        try { result = await query(reader, sql, bindings, signal); } catch (error) { failure = error; }
        const metrics = await query(control, `SELECT query_id, metric, value::UBIGINT AS counter
          FROM duckdb_logs_parsed('Metrics')
          WHERE connection_id = ? AND metric IN (${collected.map(name => `'${name}'`).join(',')})`, [id]);
        await observe(counters(metrics, failure === undefined));
        if (failure !== undefined) throw failure;
        return result;
      })().finally(() => { pending = undefined; });
      return pending;
    }, actual);
  } finally {
    await pending?.catch(() => {});
    reader?.closeSync();
    control?.closeSync();
    db.closeSync();
  }
}
