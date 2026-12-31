// Licensed under the Apache License, Version 2.0.

import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { AnalysisError, check, identifier } from './contract.mjs';
import { openDatabase, sanitized } from './refresh-store.mjs';
import { uint } from './refresh.mjs';

const application = 0x414b4d33; // AKM3
const format = 1;
const maxBytes = 64 * 1024 * 1024;
const invalid = 'INVALID_SOURCE';
const decimal = /^(0|[1-9][0-9]*)$/;
const fields = [
  'workspace_id', 'task_id', 'run_id', 'attempt_id', 'operation_id',
  'event_id', 'sequence', 'destination', 'payload',
];
const envelopeFields = [
  'workspace_id', 'task_id', 'run_id', 'operation_id',
  'event_id', 'sequence', 'destination', 'payload',
];
const documentFields = ['workspace_id', 'destination', 'operation_id'];
const required = ['workspace_id', 'task_id', 'operation_id', 'event_id', 'destination'];

const schema = `
  CREATE TABLE origin (nonce TEXT PRIMARY KEY) STRICT, WITHOUT ROWID;
  CREATE TABLE binding (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    workspace_id TEXT NOT NULL,
    destination TEXT NOT NULL,
    source_id TEXT NOT NULL
  ) STRICT;
  CREATE TABLE delivery (
    workspace_id TEXT NOT NULL,
    destination TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    position INTEGER NOT NULL UNIQUE CHECK (position > 0),
    envelope_sha256 TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    payload TEXT NOT NULL,
    PRIMARY KEY (workspace_id, destination, operation_id)
  ) STRICT, WITHOUT ROWID;
  PRAGMA application_id = ${application};
  PRAGMA user_version = ${format};
`;

// One digest is a domain tag, a zero byte and length-prefixed UTF-8 fields.
function fieldDigest(tag, values) {
  const hash = createHash('sha256');
  hash.update(Buffer.from(tag, 'utf8'));
  hash.update(Buffer.from([0]));
  for (const value of values) {
    const bytes = Buffer.from(value, 'utf8');
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32BE(bytes.length);
    hash.update(length);
    hash.update(bytes);
  }
  return hash.digest('hex');
}

function envelopeText(envelope) {
  check(envelope !== null && typeof envelope === 'object' && !Array.isArray(envelope) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(envelope)), 'INVALID_REQUEST');
  const values = {};
  for (const key of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(envelope, key);
    check(descriptor && Object.hasOwn(descriptor, 'value') &&
      typeof descriptor.value === 'string' && descriptor.value.isWellFormed(), 'INVALID_REQUEST');
    values[key] = descriptor.value;
  }
  check(decimal.test(values.sequence), 'INVALID_REQUEST');
  // The same identity fields Rust rejects when empty; run_id, attempt_id and
  // payload may be empty.
  for (const key of required) check(values[key].length > 0, 'INVALID_REQUEST');
  return values;
}

function digests(values) {
  return {
    payload_sha256: createHash('sha256').update(Buffer.from(values.payload, 'utf8')).digest('hex'),
    envelope_sha256: fieldDigest('akidb.task-envelope.v1',
      envelopeFields.map(key => values[key])),
    document_id: fieldDigest('akidb.task-envelope.v1.document',
      documentFields.map(key => values[key])),
  };
}

// A feed file belongs to one workspace, destination and source for life, so
// positions stay contiguous and a snapshot never mixes another feed's rows.
function bind(db, { workspace_id, destination, source_id }) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT OR IGNORE INTO binding VALUES (1, ?, ?, ?)')
      .run(workspace_id, destination, source_id);
    const row = db.prepare('SELECT workspace_id, destination, source_id FROM binding').get();
    db.exec('COMMIT');
    return row.workspace_id === workspace_id && row.destination === destination &&
      row.source_id === source_id;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw sanitized(error);
  }
}

function taskFeed(db, { workspace_id, destination, source_id, version, decode }) {
  // openDatabase closes the file when this throws.
  check(bind(db, { workspace_id, destination, source_id }), 'INVALID_REQUEST');
  // The file's creation nonce keeps snapshot IDs from a rebuilt file at the
  // same position distinct, so a stale offset falls back to a snapshot.
  const prefix = `task-feed-${db.prepare('SELECT nonce FROM origin').get().nonce}-`;
  let closed = false;
  function big(sql) {
    const statement = db.prepare(sql);
    statement.setReadBigInts(true);
    return statement;
  }
  const headRow = big('SELECT max(position) AS position, max(revision) AS cutoff_revision FROM delivery');
  const existing = big(`SELECT position, envelope_sha256 FROM delivery
    WHERE workspace_id=? AND destination=? AND operation_id=?`);
  const append = db.prepare(`INSERT INTO delivery
    (workspace_id, destination, operation_id, position, envelope_sha256, revision, payload)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const allRows = big('SELECT position, payload FROM delivery ORDER BY position');
  const afterRows = big('SELECT position, payload FROM delivery WHERE position > ? ORDER BY position');

  function available() {
    check(!closed, 'EXECUTION_FAILED');
  }

  function transaction(write, run) {
    try {
      db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
      try {
        const result = run();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    } catch (error) {
      throw sanitized(error);
    }
  }

  function headValues() {
    const row = headRow.get();
    const position = row?.position ?? 0n;
    return {
      position,
      cutoff_revision: row?.cutoff_revision ?? 0n,
      snapshot_id: prefix + position,
    };
  }

  function decodeRow(row) {
    let event;
    try {
      event = decode(row.payload);
    } catch {
      throw new AnalysisError(invalid);
    }
    check(event && typeof event === 'object' && !Array.isArray(event) && uint(event.revision) &&
      event.workspace_id === workspace_id, invalid);
    return { ...event, position: row.position };
  }

  function envelopeDigests(envelope) {
    return digests(envelopeText(envelope));
  }

  function deliver(envelope) {
    available();
    const values = envelopeText(envelope);
    check(values.workspace_id === workspace_id && values.destination === destination, 'INVALID_REQUEST');
    const computed = digests(values);
    return transaction(true, () => {
      const previous = existing.get(workspace_id, destination, values.operation_id);
      if (previous) {
        return previous.envelope_sha256 === computed.envelope_sha256
          ? { outcome: 'delivered', position: previous.position }
          : { outcome: 'conflict', position: previous.position };
      }
      let event;
      try {
        event = decode(values.payload);
      } catch {
        throw new AnalysisError(invalid);
      }
      check(event && typeof event === 'object' && !Array.isArray(event) && uint(event.revision), invalid);
      // Both materializations reject an event for another workspace, and a
      // stored row cannot be removed, so it must never be accepted.
      check(event.workspace_id === workspace_id, invalid);
      const position = (headRow.get()?.position ?? 0n) + 1n;
      append.run(workspace_id, destination, values.operation_id, position,
        computed.envelope_sha256, event.revision, values.payload);
      return { outcome: 'delivered', position, envelope_sha256: computed.envelope_sha256 };
    });
  }

  function lookup(operation_id, envelope_sha256) {
    available();
    check(typeof operation_id === 'string' && operation_id.isWellFormed(), 'INVALID_REQUEST');
    check(envelope_sha256 === undefined ||
      (typeof envelope_sha256 === 'string' && envelope_sha256.isWellFormed()), 'INVALID_REQUEST');
    return transaction(false, () => {
      const row = existing.get(workspace_id, destination, operation_id);
      if (!row) return { status: 'absent' };
      if (envelope_sha256 === undefined || row.envelope_sha256 === envelope_sha256) {
        return { status: 'delivered', position: row.position };
      }
      return { status: 'conflict', position: row.position };
    });
  }

  function head() {
    available();
    return transaction(false, headValues);
  }

  function readSnapshot() {
    available();
    return transaction(false, () => {
      const current = headValues();
      const rows = allRows.all().map(decodeRow);
      return {
        version, complete: true, source_id, workspace_id,
        snapshot_id: current.snapshot_id, cutoff_revision: current.cutoff_revision,
        position: current.position, row_count: current.position, rows,
      };
    });
  }

  function readChanges(from) {
    available();
    if (!from || typeof from !== 'object' || typeof from.position !== 'bigint' ||
        !uint(from.position) || typeof from.id !== 'string' ||
        from.id !== prefix + from.position) return null;
    return transaction(false, () => {
      const current = headValues();
      if (from.position > current.position) return null;
      const rows = afterRows.all(from.position).map(decodeRow);
      return {
        version, complete: true, source_id, workspace_id,
        snapshot_id: current.snapshot_id, cutoff_revision: current.cutoff_revision,
        position: current.position, row_count: current.position - from.position,
        after: from.position, from_snapshot_id: from.id, rows,
      };
    });
  }

  function close() {
    if (closed) return;
    db.close();
    closed = true;
  }

  return Object.freeze({
    envelopeDigests, deliver, lookup, head, readSnapshot, readChanges, close,
  });
}

/**
 * Open a private node:sqlite task feed for one workspace and destination.
 * The host decodes each stored payload into one materialization event.
 */
export async function openTaskFeed({
  filename, workspace_id, destination, source_id, version, decode,
}) {
  check(typeof filename === 'string' && isAbsolute(filename) && !filename.includes('\0'), 'INVALID_REQUEST');
  check(identifier(workspace_id) && identifier(destination) && identifier(source_id), 'INVALID_REQUEST');
  check(typeof version === 'number' && Number.isSafeInteger(version) && version > 0, 'INVALID_REQUEST');
  check(typeof decode === 'function', 'INVALID_REQUEST');
  return openDatabase(filename, maxBytes, {
    applicationId: application, formatVersion: format, storeSchema: schema,
    build: db => taskFeed(db, { workspace_id, destination, source_id, version, decode }),
  });
}
