// Licensed under the Apache License, Version 2.0.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { AnalysisError, date } from './contract.mjs';

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;
const DECIMAL_TYPE = /^DECIMAL\(([1-9][0-9]?),(0|[1-9][0-9]?)\)$/;
const BASE_TYPES = new Set(['VARCHAR', 'BIGINT', 'TIMESTAMP', 'DATE', 'BOOLEAN']);
const MARKER_COLUMNS = ['cutoff_revision', 'coverage_start', 'coverage_end_exclusive', 'observed_ms'];
const SIDECARS = ['-wal', '-shm', '-journal'];
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');
const DEFAULT_MAX_ROWS = 1_000_000;
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
const MAX_INT64 = 9223372036854775807n;

function invalid(code = 'INVALID_REQUEST') {
  throw new AnalysisError(code);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function checkKeys(record, allowed) {
  for (const key of Reflect.ownKeys(record)) {
    if (typeof key !== 'string' || !allowed.includes(key)) invalid();
  }
}

function validType(type) {
  if (typeof type !== 'string') return false;
  if (BASE_TYPES.has(type)) return true;
  const match = DECIMAL_TYPE.exec(type);
  if (!match) return false;
  const precision = Number(match[1]);
  const scale = Number(match[2]);
  return precision >= 1 && precision <= 38 && scale >= 0 && scale <= precision;
}

function validateTables(tables) {
  if (!isPlainObject(tables)) invalid();
  const names = Object.keys(tables);
  if (names.length < 1 || names.length > 32) invalid();
  if (Reflect.ownKeys(tables).length !== names.length) invalid();
  const entries = [];
  for (const name of names) {
    if (!IDENTIFIER.test(name)) invalid();
    const spec = tables[name];
    if (!isPlainObject(spec)) invalid();
    checkKeys(spec, ['sql', 'columns']);
    if (!Object.hasOwn(spec, 'sql') || !Object.hasOwn(spec, 'columns')) invalid();
    if (typeof spec.sql !== 'string') invalid();
    if (!Array.isArray(spec.columns)) invalid();
    if (spec.columns.length < 1 || spec.columns.length > 64) invalid();
    if (Reflect.ownKeys(spec.columns).length !== spec.columns.length + 1) invalid();
    const seen = new Set();
    const columns = [];
    for (let index = 0; index < spec.columns.length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(spec.columns, index);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) invalid();
      const column = descriptor.value;
      if (!isPlainObject(column)) invalid();
      checkKeys(column, ['name', 'type']);
      if (!Object.hasOwn(column, 'name') || !Object.hasOwn(column, 'type')) invalid();
      if (typeof column.name !== 'string' || !IDENTIFIER.test(column.name)) invalid();
      if (seen.has(column.name)) invalid();
      seen.add(column.name);
      if (!validType(column.type)) invalid();
      columns.push({ name: column.name, type: column.type });
    }
    entries.push({ name, sql: spec.sql, columns });
  }
  return entries;
}

function validateLimits(options) {
  let max_rows = DEFAULT_MAX_ROWS;
  let max_bytes = DEFAULT_MAX_BYTES;
  if (!Object.hasOwn(options, 'limits') || options.limits === undefined) {
    return { max_rows, max_bytes };
  }
  const limits = options.limits;
  if (!isPlainObject(limits)) invalid();
  checkKeys(limits, ['max_rows', 'max_bytes']);
  if (Object.hasOwn(limits, 'max_rows')) {
    if (!Number.isSafeInteger(limits.max_rows) || limits.max_rows <= 0) invalid();
    max_rows = limits.max_rows;
  }
  if (Object.hasOwn(limits, 'max_bytes')) {
    if (!Number.isSafeInteger(limits.max_bytes) || limits.max_bytes <= 0) invalid();
    max_bytes = limits.max_bytes;
  }
  return { max_rows, max_bytes };
}

function validateOptions(options) {
  if (!isPlainObject(options)) invalid();
  checkKeys(options, ['file', 'connection', 'workspace_id', 'marker', 'tables', 'limits']);
  for (const key of ['file', 'connection', 'workspace_id', 'marker', 'tables']) {
    if (!Object.hasOwn(options, key)) invalid();
  }
  const { file, connection, workspace_id, marker, tables } = options;
  if (typeof file !== 'string' || file.length === 0 || file.includes('\0')) invalid();
  if (connection === null || (typeof connection !== 'object' && typeof connection !== 'function') ||
      typeof connection.run !== 'function' || typeof connection.prepare !== 'function') invalid();
  if (typeof workspace_id !== 'string' || workspace_id.length === 0 ||
      workspace_id.length > 128 || workspace_id.includes('\0')) invalid();
  if (!isPlainObject(marker)) invalid();
  checkKeys(marker, ['sql']);
  if (!Object.hasOwn(marker, 'sql') || typeof marker.sql !== 'string') invalid();
  const tableEntries = validateTables(tables);
  const limits = validateLimits(options);
  return { file, connection, workspace_id, markerSql: marker.sql, tableEntries, limits };
}

async function assertSourceFile(file) {
  let stats;
  try {
    stats = await lstat(file);
  } catch {
    invalid('INVALID_SOURCE');
  }
  if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1) invalid('INVALID_SOURCE');

  for (const suffix of SIDECARS) {
    let sidecar;
    try {
      sidecar = await lstat(file + suffix);
    } catch (error) {
      if (error?.code !== 'ENOENT') invalid('INVALID_SOURCE');
      sidecar = undefined;
    }
    if (sidecar) invalid('INVALID_SOURCE');
  }

  let handle;
  try {
    handle = await open(file, 'r');
    const header = Buffer.alloc(100);
    const { bytesRead } = await handle.read(header, 0, 100, 0);
    if (bytesRead < 100 || !header.subarray(0, 16).equals(SQLITE_MAGIC) ||
        header[18] !== 1 || header[19] !== 1) {
      invalid('INVALID_SOURCE');
    }
  } catch (error) {
    if (error instanceof AnalysisError) throw error;
    invalid('INVALID_SOURCE');
  } finally {
    try { await handle?.close(); } catch {}
  }
}

async function sha256File(file) {
  const hash = createHash('sha256');
  try {
    for await (const chunk of createReadStream(file)) hash.update(chunk);
  } catch {
    invalid('INVALID_SOURCE');
  }
  return hash.digest('hex');
}

function validateRegisteredSql(sql) {
  if (typeof sql !== 'string' || sql.includes('\0')) invalid();
  const trimmed = sql.trim();
  if (!trimmed) invalid();
  if (!/^(?:SELECT|WITH)\b/i.test(trimmed)) invalid();
  // The workspace must reach the statement. Binding alone filters nothing,
  // so the registered SQL must also use ?1 in its row selection.
  if (!/\?1(?![0-9])/.test(sql)) invalid();
  const semicolon = sql.indexOf(';');
  if (semicolon !== -1 && /[^\s]/.test(sql.slice(semicolon + 1))) invalid();
  return trimmed.replace(/;\s*$/, '').trimEnd();
}

function closeStatement(statement) {
  try { statement?.close?.(); } catch {}
}

function checkIntegrity(database) {
  let integrity;
  let foreignKeys;
  try {
    const integrityStatement = database.prepare('PRAGMA integrity_check');
    try {
      integrityStatement.setReadBigInts(true);
      integrity = integrityStatement.all();
    } finally {
      closeStatement(integrityStatement);
    }
    const foreignStatement = database.prepare('PRAGMA foreign_key_check');
    try {
      foreignStatement.setReadBigInts(true);
      foreignKeys = foreignStatement.all();
    } finally {
      closeStatement(foreignStatement);
    }
  } catch {
    invalid('INVALID_SOURCE');
  }
  if (integrity.length !== 1 || Object.values(integrity[0])[0] !== 'ok' || foreignKeys.length !== 0) {
    invalid('INVALID_SOURCE');
  }
}

// Every registered statement must bind the workspace as ?1. SQLite rejects
// a binding the statement does not use, so a query that ignores the
// workspace fails instead of reading every workspace's rows.
function sqliteAll(statement, workspace, code) {
  try {
    return statement.all(workspace);
  } catch {
    invalid(code);
  }
}

function sqliteIterate(statement, workspace, code) {
  try {
    return statement.iterate(workspace);
  } catch {
    invalid(code);
  }
}

function integerValue(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  return null;
}

function readMarker(database, sql, workspace) {
  let statement;
  try {
    statement = database.prepare(sql);
  } catch {
    invalid('INCOMPLETE_SOURCE');
  }
  try {
    let columnNames;
    try {
      columnNames = statement.columns().map(column => column.name);
    } catch {
      invalid('INCOMPLETE_SOURCE');
    }
    if (columnNames.length !== 4 || new Set(columnNames).size !== 4 ||
        !MARKER_COLUMNS.every(name => columnNames.includes(name))) {
      invalid('INCOMPLETE_SOURCE');
    }
    statement.setReadBigInts(true);
    const rows = sqliteAll(statement, workspace, 'INCOMPLETE_SOURCE');
    if (!Array.isArray(rows) || rows.length !== 1) invalid('INCOMPLETE_SOURCE');
    const row = rows[0];
    const cutoff = integerValue(row.cutoff_revision);
    if (cutoff === null || cutoff < 0n || cutoff > MAX_INT64) invalid('INCOMPLETE_SOURCE');
    const observed = integerValue(row.observed_ms);
    // Snapshot observations use four-digit years (through 9999-12-31).
    if (observed === null || observed < 0n || observed > 253402300799999n) {
      invalid('INCOMPLETE_SOURCE');
    }
    const observedMs = Number(observed);
    let observedAt;
    try {
      observedAt = new Date(observedMs).toISOString();
    } catch {
      invalid('INCOMPLETE_SOURCE');
    }
    const start = row.coverage_start;
    const end = row.coverage_end_exclusive;
    if (typeof start !== 'string' || typeof end !== 'string' ||
        !date(start) || !date(end) || !(start < end)) {
      invalid('INCOMPLETE_SOURCE');
    }
    return {
      cutoff_revision: cutoff,
      observed_at: observedAt,
      coverage: { start, end_exclusive: end, timezone: 'UTC' },
    };
  } finally {
    closeStatement(statement);
  }
}

function valueByteLength(value) {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  if (value instanceof Uint8Array) return value.byteLength;
  if (typeof value === 'bigint') return value.toString().length;
  return Buffer.byteLength(String(value), 'utf8');
}

function readTableRows(database, sql, columns, workspace, budget) {
  let statement;
  try {
    statement = database.prepare(sql);
  } catch {
    invalid('INVALID_SOURCE');
  }
  let iterator;
  try {
    let columnNames;
    try {
      columnNames = statement.columns().map(column => column.name);
    } catch {
      invalid('INVALID_SOURCE');
    }
    if (columnNames.length !== columns.length ||
        columns.some((column, index) => column.name !== columnNames[index])) {
      invalid('INVALID_SOURCE');
    }
    statement.setReadBigInts(true);
    iterator = sqliteIterate(statement, workspace, 'INVALID_SOURCE');
    const rows = [];
    try {
      for (const row of iterator) {
        budget.rows += 1;
        if (budget.rows > budget.max_rows) invalid('LIMIT_EXCEEDED');
        const values = columns.map(column => row[column.name]);
        let bytes = 0;
        for (const value of values) bytes += valueByteLength(value);
        budget.bytes += bytes;
        if (budget.bytes > budget.max_bytes) invalid('LIMIT_EXCEEDED');
        rows.push(values);
      }
    } catch (error) {
      if (error instanceof AnalysisError) throw error;
      invalid('INVALID_SOURCE');
    }
    return rows;
  } finally {
    try { iterator?.return?.(); } catch {}
    closeStatement(statement);
  }
}

function quoteIdentifier(name) {
  return '"' + name.replaceAll('"', '""') + '"';
}

function createTableSql(name, columns) {
  const definitions = columns.map(column => `${quoteIdentifier(column.name)} ${column.type}`).join(', ');
  return `CREATE TABLE ${quoteIdentifier(name)} (${definitions})`;
}

function insertSql(name, columns) {
  const names = columns.map(column => quoteIdentifier(column.name)).join(', ');
  const placeholders = columns.map(column => {
    if (column.type === 'TIMESTAMP' || column.type === 'DATE' || column.type.startsWith('DECIMAL(')) {
      return `?::${column.type}`;
    }
    return '?';
  }).join(', ');
  return `INSERT INTO ${quoteIdentifier(name)} (${names}) VALUES (${placeholders})`;
}

// Bind each value only as the declared type. SQLite columns are dynamically
// typed, so a REAL, BLOB or mistyped value fails instead of being coerced.
function bindValue(column, value) {
  if (value === null || value === undefined) return null;
  const { type } = column;
  if (type === 'BOOLEAN') {
    if (typeof value === 'boolean') return value;
    if (value === 0n || value === 0) return false;
    if (value === 1n || value === 1) return true;
    if (typeof value === 'string') {
      const lower = value.toLowerCase();
      if (lower === '0' || lower === 'false') return false;
      if (lower === '1' || lower === 'true') return true;
    }
    invalid('INVALID_SOURCE');
  }
  if (type === 'BIGINT') {
    if (typeof value === 'bigint') return value;
    invalid('INVALID_SOURCE');
  }
  if (type.startsWith('DECIMAL(')) {
    // A REAL cannot carry an exact decimal. Accept only text or integers
    // that fit the declared precision and scale, so the cast never rounds.
    const text = typeof value === 'bigint' ? value.toString() : value;
    const [, precision, scale] = DECIMAL_TYPE.exec(type).map(Number);
    const match = typeof text === 'string' && /^-?([0-9]+)(?:\.([0-9]+))?$/.exec(text);
    if (!match) invalid('INVALID_SOURCE');
    const whole = match[1].replace(/^0+(?=[0-9])/, '');
    const fraction = match[2] ?? '';
    if (fraction.length > scale || (whole === '0' ? 0 : whole.length) > precision - scale) {
      invalid('INVALID_SOURCE');
    }
    return text;
  }
  if (typeof value !== 'string') invalid('INVALID_SOURCE');
  // Reject text the cast would truncate or reinterpret.
  if (type === 'DATE' && !date(value)) invalid('INVALID_SOURCE');
  if (type === 'TIMESTAMP' &&
      !/^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:[ T][0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?Z?)?$/.test(value)) {
    invalid('INVALID_SOURCE');
  }
  return value;
}

async function runDuckDb(connection, sql, bindings) {
  const result = await connection.run(sql, bindings);
  try {
    if (result && typeof result.getRowObjects === 'function') return await result.getRowObjects();
    return [];
  } finally {
    try { result?.closeSync?.(); } catch {}
  }
}

async function stageTables(connection, tableRows, file, beforeHash) {
  let open = false;
  try {
    await runDuckDb(connection, 'BEGIN');
    open = true;
    for (const table of tableRows) {
      try {
        await runDuckDb(connection, createTableSql(table.name, table.columns));
      } catch (error) {
        if (error instanceof AnalysisError) throw error;
        invalid('INVALID_REQUEST');
      }
      const statement = await connection.prepare(insertSql(table.name, table.columns));
      try {
        for (const row of table.rows) {
          statement.bind(table.columns.map((column, index) => bindValue(column, row[index])));
          let result;
          try {
            result = await statement.run();
          } finally {
            try { result?.closeSync?.(); } catch {}
          }
        }
      } finally {
        try { statement.destroySync?.(); } catch {}
      }
      const countRows = await runDuckDb(connection, `SELECT count(*) FROM ${quoteIdentifier(table.name)}`);
      const rawCount = countRows?.[0] ? Object.values(countRows[0])[0] : undefined;
      let actual;
      if (typeof rawCount === 'bigint') actual = rawCount;
      else if (typeof rawCount === 'number' && Number.isSafeInteger(rawCount) && rawCount >= 0) {
        actual = BigInt(rawCount);
      } else {
        invalid('INVALID_RESULT');
      }
      if (actual !== BigInt(table.rows.length)) invalid('INVALID_RESULT');
    }
    // Recheck the path as well as its bytes, so a file replaced after the
    // first checks cannot pass by hashing the same replacement twice.
    await assertSourceFile(file);
    const afterHash = await sha256File(file);
    if (afterHash !== beforeHash) invalid('INVALID_SOURCE');
    await runDuckDb(connection, 'COMMIT');
    open = false;
    return Object.fromEntries(tableRows.map(table => [table.name, BigInt(table.rows.length)]));
  } catch (error) {
    if (open) {
      try { await runDuckDb(connection, 'ROLLBACK'); } catch {}
    }
    // A value DuckDB cannot store as the declared type is a source problem.
    if (error instanceof AnalysisError) throw error;
    invalid('INVALID_SOURCE');
  }
}

/**
 * Read one offline AkiDB-S SQLite backup or export into a host-owned DuckDB
 * connection and return a snapshot descriptor for `grant.snapshot`.
 */
export async function stageAkidbSSnapshot(options) {
  const { file, connection, workspace_id, markerSql, tableEntries, limits } = validateOptions(options);
  await assertSourceFile(file);
  const beforeHash = await sha256File(file);
  // Check the path again just before SQLite opens it.
  await assertSourceFile(file);

  let database;
  let marker;
  let tableRows;
  try {
    try {
      database = new DatabaseSync(file, { readOnly: true, allowExtension: false });
    } catch {
      invalid('INVALID_SOURCE');
    }
    try {
      database.exec('PRAGMA query_only = 1');
      database.exec('PRAGMA trusted_schema = 0');
    } catch {
      invalid('INVALID_SOURCE');
    }
    let journal;
    try {
      journal = database.prepare('PRAGMA journal_mode').get();
    } catch {
      invalid('INVALID_SOURCE');
    }
    if (String(Object.values(journal ?? {})[0]).toLowerCase() === 'wal') invalid('INVALID_SOURCE');
    checkIntegrity(database);
    const markerQuery = validateRegisteredSql(markerSql);
    const tableQueries = tableEntries.map(entry => ({
      ...entry,
      sql: validateRegisteredSql(entry.sql),
    }));
    marker = readMarker(database, markerQuery, workspace_id);
    const budget = { rows: 0, bytes: 0, max_rows: limits.max_rows, max_bytes: limits.max_bytes };
    tableRows = tableQueries.map(entry => ({
      name: entry.name,
      columns: entry.columns,
      rows: readTableRows(database, entry.sql, entry.columns, workspace_id, budget),
    }));
  } finally {
    if (database) {
      try { database.close(); } catch {}
    }
  }

  const tables = await stageTables(connection, tableRows, file, beforeHash);
  const snapshot = {
    id: `akidb-s/sha256:${beforeHash}`,
    observed_at: marker.observed_at,
    cutoff_revision: marker.cutoff_revision,
    complete: true,
    coverage: marker.coverage,
  };
  return { snapshot, tables, source_sha256: beforeHash };
}
