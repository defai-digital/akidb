// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  exportAnalysisReceipt, getAnalysisEvidence, importAnalysisReceipt, registerDataset, replayAnalysis,
  startAnalysis,
} from 'akidb-a';
import { canonical } from '../src/runtime.mjs';
import { common, definition, model, policy } from './support/catalog.mjs';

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
const key = new Uint8Array(32).fill(7);
const otherModel = registerDataset({ ...structuredClone(definition), dataset: 'returns', version: 8 });

async function publish(host = owner, input = goal) {
  const session = await (await startAnalysis(model, input, host)).result;
  assert.equal(session.status, 'completed', session.error);
  return session;
}

const roundTrip = record => JSON.parse(JSON.stringify(record));
const flip = text => (text[0] === '0' ? '1' : '0') + text.slice(1);
function macOf(record, signingKey = key) {
  const { format, version, session_id, model_digest, session, receipt } = record;
  return createHmac('sha256', signingKey)
    .update(JSON.stringify(canonical({ format, version, session_id, model_digest, session, receipt })))
    .digest('hex');
}

test('an exported receipt survives JSON and replays to the original fingerprint', async () => {
  const original = await publish();
  const record = exportAnalysisReceipt(model, original, { key });
  assert.equal(record.format, 'akidb-a-analysis-receipt');
  assert.equal(record.version, 1);
  assert.equal(record.session_id, original.session_id);
  assert.match(record.model_digest, /^[0-9a-f]{64}$/);
  assert.match(record.mac, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(record.receipt), ['input', 'retained', 'initial', 'steps']);
  const text = JSON.stringify(record);
  assert.doesNotMatch(text,
    /example-reader|policy1|workspace_id|"visible"|order_id|accounts|retain_for_replay|"authorize"|"read"/);

  const imported = importAnalysisReceipt(model, JSON.parse(text), { key });
  assert.notEqual(imported, original);
  assert.deepEqual(imported, original);
  assert.ok(Object.isFrozen(imported));
  assert.ok(Object.isFrozen(imported.request));
  assert.ok(Object.isFrozen(imported.result));
  assert.equal(Object.getOwnPropertyDescriptor(imported, 'request').enumerable, true);
  assert.equal(Object.getOwnPropertyDescriptor(imported, 'schema_version').enumerable, true);

  const evidence = original.result.evidence[0];
  assert.deepEqual(await getAnalysisEvidence(model, imported, evidence.evidence_id, owner), evidence);
  const replay = await (await replayAnalysis(model, imported, owner)).result;
  assert.equal(replay.status, 'completed', replay.error);
  assert.equal(replay.result.manifest.result_fingerprint, original.result.manifest.result_fingerprint);
  assert.equal(replay.result.manifest.replay_of, original.session_id);
});

test('a fresh node process imports and replays an exported receipt', async () => {
  const original = await publish();
  const record = exportAnalysisReceipt(model, original, { key });
  const directory = mkdtempSync(join(tmpdir(), 'akidb-a-receipt-'));
  try {
    const recordPath = join(directory, 'receipt.json');
    const keyPath = join(directory, 'key.bin');
    writeFileSync(recordPath, JSON.stringify(record));
    writeFileSync(keyPath, key);
    const output = execFileSync(process.execPath, [
      fileURLToPath(new URL('./support/receipt-replay.mjs', import.meta.url)), recordPath, keyPath,
    ], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' });
    const result = JSON.parse(output.trim().split('\n').at(-1));
    assert.equal(result.status, 'completed', result.error);
    assert.equal(result.result_fingerprint, original.result.manifest.result_fingerprint);
    assert.equal(result.replay_of, original.session_id);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('tampered records and wrong or short keys are rejected', async () => {
  const original = await publish();
  const record = exportAnalysisReceipt(model, original, { key });
  const changes = [
    r => { r.session.result.warnings.push('TAMPERED'); },
    r => { r.receipt.steps[0].input = flip(r.receipt.steps[0].input); },
    r => { r.receipt.initial.policy = flip(r.receipt.initial.policy); },
    r => { r.model_digest = flip(r.model_digest); },
    r => { r.mac = flip(r.mac); },
  ];
  for (const change of changes) {
    const tampered = roundTrip(record);
    assert.equal(typeof tampered.receipt.steps[0].input, 'string');
    change(tampered);
    assert.throws(() => importAnalysisReceipt(model, tampered, { key }), { code: 'INVALID_RESULT' });
  }
  assert.throws(() => importAnalysisReceipt(model, roundTrip(record), { key: new Uint8Array(32).fill(9) }),
    { code: 'INVALID_RESULT' });
  for (const bad of [new Uint8Array(31), Buffer.alloc(16), 'x'.repeat(32), null, undefined]) {
    assert.throws(() => importAnalysisReceipt(model, roundTrip(record), { key: bad }), { code: 'INVALID_REQUEST' });
    assert.throws(() => exportAnalysisReceipt(model, original, { key: bad }), { code: 'INVALID_REQUEST' });
  }
  assert.throws(() => importAnalysisReceipt(model, roundTrip(record), {}), { code: 'INVALID_REQUEST' });

  for (const change of [
    r => { r.format = 'other'; },
    r => { r.version = 2; },
    r => { r.extra = true; },
    r => { delete r.receipt.steps; },
  ]) {
    const malformed = roundTrip(record);
    change(malformed);
    malformed.mac = macOf(malformed);
    assert.throws(() => importAnalysisReceipt(model, malformed, { key }), { code: 'INVALID_RESULT' });
  }
  assert.throws(() => importAnalysisReceipt(model, null, { key }), { code: 'INVALID_RESULT' });
});

test('import reads each value once, so a proxy cannot show the MAC one session and register another', async () => {
  const original = await publish();
  const record = roundTrip(exportAnalysisReceipt(model, original, { key }));
  const forged = structuredClone(record.session);
  forged.result.warnings.push('FORGED');
  const session = new Proxy(record.session, {
    get: (target, property) => Reflect.get(forged, property),
  });
  assert.throws(() => importAnalysisReceipt(model, { ...record, session }, { key }), { code: 'INVALID_RESULT' });
  assert.throws(() => importAnalysisReceipt(model, undefined, { key }), { code: 'INVALID_RESULT' });
});

test('retained imported steps must match the stored step rule', async () => {
  const original = await publish();
  const record = exportAnalysisReceipt(model, original, { key });
  for (const change of [
    r => { r.receipt.steps[0].fallback = 'yes'; },
    r => { r.receipt.steps[0].limit = 'budget'; },
    r => { delete r.receipt.steps[0].input; },
    // Correctly signed records must still match what publish() produces.
    r => { r.receipt.steps[0].input = 'not-a-digest'; },
    r => { r.receipt.steps.forEach(step => { step.id = 'other-' + step.id; }); },
  ]) {
    const tampered = roundTrip(record);
    assert.equal(tampered.receipt.steps[0].limit, null);
    change(tampered);
    tampered.mac = macOf(tampered);
    assert.throws(() => importAnalysisReceipt(model, tampered, { key }), { code: 'INVALID_RESULT' });
  }
});

test('a receipt belongs to one model digest', async () => {
  const original = await publish();
  const record = exportAnalysisReceipt(model, original, { key });
  assert.throws(() => importAnalysisReceipt(otherModel, roundTrip(record), { key }), { code: 'INVALID_SOURCE' });
  assert.throws(() => exportAnalysisReceipt(otherModel, original, { key }), { code: 'INVALID_SOURCE' });
  const tampered = roundTrip(record);
  tampered.model_digest = flip(tampered.model_digest);
  tampered.mac = macOf(tampered);
  assert.throws(() => importAnalysisReceipt(model, tampered, { key }), { code: 'INVALID_SOURCE' });
});

test('non-retained receipts import for evidence lookup but never replay', async () => {
  const original = await publish({ ...owner, retain_for_replay: false });
  assert.match(original.result.manifest.replay_unavailable, /retained/);
  const record = exportAnalysisReceipt(model, original, { key });
  const loaded = roundTrip(record);
  assert.equal(loaded.receipt.retained, false);
  const imported = importAnalysisReceipt(model, loaded, { key });
  assert.deepEqual(imported, original);
  await assert.rejects(replayAnalysis(model, imported, owner), { code: 'REPLAY_UNAVAILABLE' });
  const evidence = original.result.evidence[0];
  assert.deepEqual(await getAnalysisEvidence(model, imported, evidence.evidence_id, owner), evidence);
});

test('importing the same record twice returns distinct valid objects', async () => {
  const original = await publish();
  const record = roundTrip(exportAnalysisReceipt(model, original, { key }));
  const first = importAnalysisReceipt(model, record, { key });
  const second = importAnalysisReceipt(model, record, { key });
  assert.notEqual(first, second);
  assert.deepEqual(first, second);
  assert.deepEqual(first, original);
  const evidence = original.result.evidence[0];
  assert.deepEqual(await getAnalysisEvidence(model, first, evidence.evidence_id, owner), evidence);
  assert.deepEqual(await getAnalysisEvidence(model, second, evidence.evidence_id, owner), evidence);
  const replay = await (await replayAnalysis(model, second, owner)).result;
  assert.equal(replay.result.manifest.result_fingerprint, original.result.manifest.result_fingerprint);
});

test('replay of an imported session rejects changed rows and snapshot identity like the original', async () => {
  const original = await publish();
  const imported = importAnalysisReceipt(model,
    roundTrip(exportAnalysisReceipt(model, original, { key })), { key });
  const changedRows = { ...owner, authorize(plan) {
    const after = plan.period.start === goal.period.start;
    return { ...grant, read: async () => [{
      valid_source: true, valid_grain: true, valid_relationships: true, output_rows: 1n, level_id: 0n,
      m0_0: after ? '5.20' : '2.10', ...(plan.group_by.length && { d0: 'east' }),
    }] };
  } };
  for (const session of [original, imported]) {
    const replay = await (await replayAnalysis(model, session, changedRows)).result;
    assert.equal(replay.status, 'failed');
    assert.equal(replay.error, 'INVALID_RESULT');
  }
  const changedSource = { ...owner, authorize(plan) {
    const current = owner.authorize(plan);
    return { ...current, snapshot: { ...current.snapshot, id: 'dec-1' } };
  } };
  for (const session of [original, imported]) {
    await assert.rejects(replayAnalysis(model, session, changedSource), { code: 'INVALID_SOURCE' });
  }
});

test('exporting an unknown session fails', async () => {
  const original = await publish();
  for (const unknown of [undefined, {}, structuredClone(original), { ...original }]) {
    assert.throws(() => exportAnalysisReceipt(model, unknown, { key }), { code: 'UNKNOWN_EVIDENCE' });
  }
});
