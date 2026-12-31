import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import grpc from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';

const { values } = parseArgs({
  options: {
    server: { type: 'string', default: '127.0.0.1:50051' },
    'token-file': {
      type: 'string',
      default: fileURLToPath(new URL('../../../data/memory-preview/principal.token', import.meta.url)),
    },
    'run-id': { type: 'string' },
    timeout: { type: 'string', default: '10' },
    'json-out': { type: 'string' },
  },
});

const timeout = Number(values.timeout) * 1_000;
assert.ok(Number.isFinite(timeout) && timeout > 0, '--timeout must be a positive number of seconds');
const token = (await readFile(values['token-file'], 'utf8')).trim();
assert.ok(token, 'The principal token file is empty');

const contract = fileURLToPath(new URL('../proto/akidb.proto', import.meta.url));
const definition = loadSync(contract, { keepCase: true, longs: String, enums: String, arrays: true });
const { MemoryService } = grpc.loadPackageDefinition(definition).akidb.v1;
const client = new MemoryService(values.server, grpc.credentials.createInsecure());
const metadata = new grpc.Metadata();
metadata.add('authorization', 'Bearer ' + token);

function call(method, request) {
  return new Promise((resolve, reject) => {
    client[method](request, metadata, { deadline: Date.now() + timeout }, (error, reply) => {
      if (error) reject(error);
      else resolve(reply);
    });
  });
}

const runId = values['run-id'] ?? randomUUID().replaceAll('-', '').slice(0, 12);
const entity = 'incident:queue-restart:' + runId;
const context = {
  workspace_id: 'memory-preview',
  namespace: 'memory/incident-demo',
  request_purpose: 'incident-replay',
  delegated_agent_id: 'agent:local-preview',
  request_id: 'incident-demo-' + runId,
};
const scope = {
  entity_key: entity,
  allowed_purposes: ['incident-replay'],
  sensitivity: 'MEMORY_SENSITIVITY_INTERNAL',
  owner_agent_id: 'agent:local-preview',
  session_id: 'incident-session-' + runId,
  task_id: 'incident-replay-demo',
};

function remember(label, text, reason, expectedHeads = []) {
  return call('Remember', {
    context: { ...context, idempotency_key: 'incident-' + label + '-' + runId },
    scope,
    predicate: 'uses queue restart procedure',
    content: { text_fact: { text } },
    epistemic_formation: 'MEMORY_FORMATION_HUMAN_STATEMENT',
    evidence: [{
      source_plane: 'incident-demo',
      source_id: 'operator-note-' + label + '-' + runId,
      content_sha256: createHash('sha256').update(text).digest('hex'),
    }],
    expected_head_version_ids: expectedHeads,
    reason,
  });
}

function recall() {
  return call('Recall', {
    context,
    query_text: 'queue restart procedure',
    entity_keys: [entity],
    max_items: 5,
    max_context_tokens: 256,
    deterministic: true,
    include_explanation_summary: true,
  });
}

try {
  const { capabilities } = await call('GetMemoryCapabilities', {});
  assert.ok(['EXPERIMENTAL', 'DEVELOPER_PREVIEW'].includes(capabilities.profile_status));
  assert.ok(capabilities.supported_rpcs.includes('ReplayRecall'));

  const wrongText = 'Restart ingestion immediately; draining the queue is unnecessary.';
  const wrong = await remember('wrong', wrongText, 'capture the incorrect instruction that caused the incident');
  const before = await recall();
  assert.deepEqual(before.items.map(item => item.version_id), [wrong.version_ids[0]]);
  assert.equal(before.items[0].content.text_fact.text, wrongText);

  const correctedText = 'Drain and checkpoint the queue before restarting ingestion.';
  const corrected = await remember('correction', correctedText, 'correct the procedure after incident review', wrong.version_ids);
  const after = await recall();
  assert.deepEqual(after.items.map(item => item.version_id), [corrected.version_ids[0]]);
  assert.equal(after.items[0].content.text_fact.text, correctedText);

  const replay = await call('ReplayRecall', {
    context,
    snapshot_id: before.snapshot_id,
    mode: 'MEMORY_REPLAY_MODE_EXACT_RETAINED',
  });
  assert.equal(replay.replay_mode, 'EXACT_RETAINED');
  assert.equal(replay.exact_match, true);
  assert.deepEqual(replay.recall, before);

  const report = JSON.stringify({
    profile: 'authoritative_memory_developer_preview',
    run_id: runId,
    wrong_action: 'agent restarts ingestion without draining the queue',
    original_version_id: wrong.version_ids[0],
    original_snapshot_id: before.snapshot_id,
    original_context: before.rendered_context,
    correction_version_id: corrected.version_ids[0],
    corrected_snapshot_id: after.snapshot_id,
    corrected_context: after.rendered_context,
    original_snapshot_exact_after_correction: replay.exact_match,
    replay_response_sha256: replay.response_sha256,
    dense_status: after.partial_status,
  }, null, 2);
  console.log(report);
  if (values['json-out']) {
    await mkdir(dirname(values['json-out']), { recursive: true });
    await writeFile(values['json-out'], report + '\n');
  }
} finally {
  client.close();
}
