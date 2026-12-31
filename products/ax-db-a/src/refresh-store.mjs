// Licensed under the Apache License, Version 2.0.

import { createHash, randomUUID } from 'node:crypto';
import { closeSync, linkSync, lstatSync, openSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { AnalysisError, check } from './contract.mjs';

// The private store holds keyed contributions and counts for a single
// authorized chart. Its transaction also publishes the active manifest.
const application = 0x414b4d31; // AKM1
const format = 1;
const schema = `
  CREATE TABLE origin (nonce TEXT PRIMARY KEY) STRICT, WITHOUT ROWID;
  CREATE TABLE manifest (
    slot INTEGER PRIMARY KEY CHECK (slot = 1),
    scope TEXT NOT NULL, snapshot_id TEXT NOT NULL, observed_at TEXT NOT NULL,
    cutoff_revision INTEGER NOT NULL, position INTEGER NOT NULL, proof TEXT NOT NULL
  ) STRICT;
  CREATE TABLE seen (
    run TEXT NOT NULL, rev INTEGER NOT NULL, digest TEXT NOT NULL,
    PRIMARY KEY (run, rev)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE latest (
    run TEXT PRIMARY KEY, rev INTEGER NOT NULL, contribution TEXT
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE counts (
    bucket TEXT PRIMARY KEY, wins INTEGER NOT NULL, runs INTEGER NOT NULL,
    CHECK (wins >= 0 AND wins <= runs)
  ) STRICT, WITHOUT ROWID;
  PRAGMA application_id = ${application};
  PRAGMA user_version = ${format};
`;

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function sanitized(error) {
  if (error instanceof AnalysisError) return error;
  // SQLite can return extended codes. Only expose a bounded error class.
  switch (error?.errcode & 255) {
    case 5: case 6: return new AnalysisError('OWNER_BUSY');
    case 13: return new AnalysisError('LIMIT_EXCEEDED');
    case 11: case 19: case 26: return new AnalysisError('INVALID_RESULT');
    default: return new AnalysisError('EXECUTION_FAILED');
  }
}

const staging = (filename, nonce) => join(dirname(filename), `.akidb-a-${nonce}.init`);

function initialize(DatabaseSync, filename, storeSchema) {
  // Publish only a committed database. A hard link, unlike rename on POSIX,
  // cannot overwrite a concurrently created store or an unrelated file.
  const nonce = randomUUID();
  const temporary = staging(filename, nonce);
  closeSync(openSync(temporary, 'wx', 0o600));
  try {
    const db = new DatabaseSync(temporary);
    try {
      db.exec(`PRAGMA synchronous=FULL; BEGIN IMMEDIATE; ${storeSchema}`);
      db.prepare('INSERT INTO origin VALUES (?)').run(nonce);
      db.exec('COMMIT');
    } finally {
      db.close();
    }
    try {
      linkSync(temporary, filename);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  } finally {
    rmSync(temporary, { force: true });
  }
}

function finishPublication(filename, nonce) {
  // If the creator exited between link and unlink, only its recorded
  // staging name may be removed, and only when it points to this inode.
  const file = lstatSync(filename, { bigint: true });
  if (file.nlink === 1n) return;
  check(file.nlink === 2n && typeof nonce === 'string' && /^[0-9a-f-]{36}$/.test(nonce), 'INVALID_SOURCE');
  const temporary = staging(filename, nonce);
  check(basename(temporary) !== basename(filename).toLowerCase(), 'INVALID_SOURCE');
  const other = lstatSync(temporary, { bigint: true, throwIfNoEntry: false });
  if (other?.ino === file.ino && other.dev === file.dev) {
    rmSync(temporary, { force: true });
  }
  check(lstatSync(filename).nlink === 1, 'INVALID_SOURCE');
}

export async function openDatabase(filename, maxBytes, { applicationId, formatVersion, storeSchema, build }) {
  check(typeof filename === 'string' && isAbsolute(filename) && !filename.includes('\0'));
  check(Number.isSafeInteger(maxBytes) && maxBytes >= 65_536);
  let database;
  try {
    // Load the built-in driver only when the host opts into materialization.
    const { DatabaseSync } = await import('node:sqlite');
    if (!lstatSync(filename, { throwIfNoEntry: false })) initialize(DatabaseSync, filename, storeSchema);
    const stat = lstatSync(filename);
    check(stat.isFile() && stat.size > 0, 'INVALID_SOURCE');
    check(stat.size <= maxBytes, 'LIMIT_EXCEEDED');
    const pragma = key => database.prepare(`PRAGMA ${key}`).get()[key];
    function open() {
      database = new DatabaseSync(filename);
      database.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA temp_store=MEMORY');
      check(pragma('application_id') === applicationId && pragma('user_version') === formatVersion, 'INVALID_SOURCE');
    }
    open();
    if (stat.nlink !== 1) {
      // Windows can deny deletion of an alias while SQLite holds a handle.
      const nonce = database.prepare('SELECT nonce FROM origin').get()?.nonce;
      database.close();
      database = undefined;
      finishPublication(filename, nonce);
      open();
    }
    const pages = Math.floor(maxBytes / pragma('page_size'));
    check(pages > 0, 'LIMIT_EXCEEDED');
    database.exec(`PRAGMA max_page_count=${pages}`);
    check(pragma('max_page_count') <= pages, 'LIMIT_EXCEEDED');
    check(pragma('quick_check') === 'ok', 'INVALID_RESULT');
    return build(database);
  } catch (error) {
    database?.close();
    throw sanitized(error);
  }
}

export function openStore(filename, maxBytes) {
  return openDatabase(filename, maxBytes, {
    applicationId: application, formatVersion: format, storeSchema: schema, build: statements,
  });
}

function statements(db) {
  function big(sql) {
    const statement = db.prepare(sql);
    statement.setReadBigInts(true);
    return statement;
  }
  const head = big('SELECT * FROM manifest WHERE slot=1');
  const publish = db.prepare('INSERT OR REPLACE INTO manifest VALUES (1,?,?,?,?,?,?)');
  const already = db.prepare('SELECT digest FROM seen WHERE run=? AND rev=?');
  const remember = db.prepare('INSERT INTO seen VALUES (?,?,?)');
  const latest = big('SELECT rev, contribution FROM latest WHERE run=?');
  const replace = db.prepare('INSERT OR REPLACE INTO latest VALUES (?,?,?)');
  const add = db.prepare(`INSERT INTO counts VALUES (?, ?, 1)
    ON CONFLICT(bucket) DO UPDATE SET runs=runs+1, wins=wins+excluded.wins`);
  const remove = db.prepare('UPDATE counts SET runs=runs-1, wins=wins-? WHERE bucket=?');
  const prune = db.prepare('DELETE FROM counts WHERE bucket=? AND runs=0');
  const totals = big('SELECT bucket, wins, runs FROM counts ORDER BY bucket');

  return {
    begin(write) { db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN'); },
    commit() { db.exec('COMMIT'); },
    rollback() {
      // A full disk can already have rolled back the transaction.
      if (db.isTransaction) db.exec('ROLLBACK');
    },
    close() { db.close(); },
    clear() { db.exec('DELETE FROM counts; DELETE FROM latest; DELETE FROM seen; DELETE FROM manifest'); },
    stageChanges() { db.exec('SAVEPOINT changes'); },
    discardChanges() { db.exec('ROLLBACK TO changes; RELEASE changes'); },
    preserveHistory() { db.exec('CREATE TEMP TABLE published AS SELECT * FROM seen'); },
    verifyHistory() {
      // A complete same-source history must include every published revision,
      // even if it no longer contributes to a count. Delivery order may vary.
      const mismatch = db.prepare(`
        SELECT seen.digest IS NULL AS missing
        FROM published LEFT JOIN seen USING (run, rev)
        WHERE published.digest IS NOT seen.digest LIMIT 1
      `).get();
      db.exec('DROP TABLE temp.published');
      check(!mismatch, mismatch?.missing ? 'INCOMPLETE_SOURCE' : 'CONFLICTING_REVISION');
    },
    head() { return head.get(); },
    publish(scope, snapshot, proof) {
      publish.run(scope, snapshot.id, snapshot.observed_at, snapshot.cutoff_revision, snapshot.position, proof);
    },
    apply(run, rev, fingerprint, contribution) {
      const previous = already.get(run, rev);
      if (previous) {
        check(previous.digest === fingerprint, 'CONFLICTING_REVISION');
        return;
      }
      remember.run(run, rev, fingerprint);
      const prior = latest.get(run);
      if (prior && rev < prior.rev) return;
      if (prior?.contribution) {
        const { buckets, win } = JSON.parse(prior.contribution);
        for (const bucket of buckets) {
          check(remove.run(win, bucket).changes === 1, 'INVALID_RESULT');
          prune.run(bucket);
        }
      }
      if (contribution) {
        for (const bucket of contribution.buckets) add.run(bucket, contribution.win);
      }
      replace.run(run, rev, contribution && JSON.stringify(contribution));
    },
    groups(plan, scope, snapshot, maxBytes) {
      const groups = new Map();
      const proof = createHash('sha256');
      proof.update(JSON.stringify([scope, snapshot.id, snapshot.observed_at,
        String(snapshot.cutoff_revision), String(snapshot.position)]));
      let bytes = 0;
      for (const { bucket, wins, runs } of totals.iterate()) {
        proof.update(JSON.stringify([bucket, String(wins), String(runs)]));
        // Verify a previous manifest without buffering the old result.
        if (maxBytes === undefined) continue;
        bytes += Buffer.byteLength(bucket);
        check(groups.size < plan.budget.max_rows && bytes <= maxBytes, 'LIMIT_EXCEEDED');
        const record = JSON.parse(bucket);
        const level = plan.rollup ? Number(record.grouping_id) : 0;
        groups.set(bucket, { record, level, wins, runs });
      }
      return { groups, proof: proof.digest('hex') };
    },
  };
}
