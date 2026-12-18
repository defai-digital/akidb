// Licensed under the Apache License, Version 2.0.

// Persist a replay receipt in a host-owned SQLite table, then replay it.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  exportAnalysisReceipt, importAnalysisReceipt, replayAnalysis, startAnalysis,
} from 'akidb-a';
import { common, model, policy } from '../test/support/catalog.mjs';

const goal = {
  goal: 'diagnose_change', dataset: model.dataset, metric: 'sales', allowed_dimensions: ['region'],
  period: common.period, baseline_period: { start: '2026-10-01', end_exclusive: common.period.start },
};
const grant = {
  ...policy, dataset: model,
  snapshot: { ...policy.snapshot, coverage: { start: goal.baseline_period.start, end_exclusive: goal.period.end_exclusive } },
  reuse: { principal_id: 'example-reader', policy_version: 'policy1', source_version: 'source1', data_revision: 'v1' },
};
const owner = {
  retain_for_replay: true,
  authorize(plan) {
    const after = plan.period.start === goal.period.start;
    return { ...grant, read: async () => [{
      valid_source: true, valid_grain: true, valid_relationships: true, output_rows: 1n, level_id: 0n,
      m0_0: after ? '4.20' : '2.10', ...(plan.group_by.length && { d0: 'east' }),
    }] };
  },
};

const schema = `
  CREATE TABLE IF NOT EXISTS analysis_receipts(
    workspace_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    model_digest TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(workspace_id, session_id)
  )`;

function openStore(filename) {
  const database = new DatabaseSync(filename);
  database.exec('PRAGMA journal_mode = WAL');
  database.exec(schema);
  return database;
}

function saveReceipt(database, workspaceId, record) {
  database.prepare(`INSERT INTO analysis_receipts(
    workspace_id, session_id, model_digest, body, created_at
  ) VALUES (?, ?, ?, ?, ?)`).run(
    workspaceId, record.session_id, record.model_digest, JSON.stringify(record), new Date().toISOString());
}

function loadReceipt(database, workspaceId, sessionId) {
  const row = database.prepare(
    'SELECT body FROM analysis_receipts WHERE workspace_id = ? AND session_id = ?',
  ).get(workspaceId, sessionId);
  assert.ok(row, 'saved receipt not found');
  return JSON.parse(row.body);
}

const directory = mkdtempSync(join(tmpdir(), 'akidb-a-receipts-'));
const filename = join(directory, 'receipts.sqlite');
// The host owns both the store and the HMAC key. The SDK opens neither.
const key = randomBytes(32);
try {
  const original = await (await startAnalysis(model, goal, owner)).result;
  assert.equal(original.status, 'completed', original.error);
  const record = exportAnalysisReceipt(model, original, { key });

  let database = openStore(filename);
  try {
    saveReceipt(database, grant.workspace_id, record);
  } finally {
    database.close();
  }

  // Reopen the host store as the next process would.
  database = openStore(filename);
  try {
    const loaded = loadReceipt(database, grant.workspace_id, record.session_id);
    const imported = importAnalysisReceipt(model, loaded, { key });
    const replay = await (await replayAnalysis(model, imported, owner)).result;
    assert.equal(replay.status, 'completed', replay.error);
    assert.equal(replay.result.manifest.result_fingerprint, original.result.manifest.result_fingerprint);
    console.log(JSON.stringify({
      session_id: record.session_id,
      replay_of: replay.result.manifest.replay_of,
      result_fingerprint: replay.result.manifest.result_fingerprint,
    }, null, 2));
  } finally {
    database.close();
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
