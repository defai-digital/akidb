// Licensed under the Apache License, Version 2.0.

// Opt-in companion to the default non-retaining evaluation. Keep replay
// and evidence lookups out of the original timing and read measurements.
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createAnalyticsRuntime, getAnalysisEvidence, registerDataset, replayAnalysis, startAnalysis } from 'akidb-a';
import metadata from '../package.json' with { type: 'json' };
import { createMcpSession, serveStdio } from '../src/mcp.mjs';
import { loadEngine, withDirect, withFixture } from '../test/support/duckdb.mjs';
import { gradeAnswer, projectAnswer } from './verified-answer.mjs';
import { definition, policy } from './verified-fixtures.mjs';
import { salesFixture } from './verified-grader.mjs';

const model = registerDataset(definition);
const engine = loadEngine();
const terminal = new Set(['completed', 'partial', 'failed', 'cancelled']);

async function withSdk(grant, read, run) {
  const runtime = createAnalyticsRuntime({ max_concurrent: 1, max_queued: 16 });
  const reuse = { principal_id: 'local-operator', policy_version: '1', source_version: '1', data_revision: grant.snapshot.id };
  const host = runtime.host({ retain_for_replay: grant.retain_for_replay,
    allow_ratio_contributions: grant.allow_ratio_contributions, authorize: () => ({ ...grant, read, reuse }) });
  try {
    return await run({
      start: async goal => (await startAnalysis(model, goal, host)).result,
      replay: async session => (await replayAnalysis(model, session, host)).result,
      evidence: (session, id) => getAnalysisEvidence(model, session, id, host),
    });
  } finally {
    await runtime.close();
  }
}

async function withMcp(grant, read, run) {
  const server = createMcpSession({ policy: grant, read, version: metadata.version });
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = createInterface({ input: output });
  const replies = lines[Symbol.asyncIterator]();
  const serving = serveStdio(server, input, output);
  let nextId = 0;
  const send = message => input.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  async function request(method, params) {
    const id = ++nextId;
    send({ method, params, id });
    const timeout = setTimeout(() => lines.close(), grant.budget.timeout_ms + 2000);
    const { value, done } = await replies.next().finally(() => clearTimeout(timeout));
    assert.equal(done, false, 'MCP response missing');
    const response = JSON.parse(value);
    assert.equal(response.jsonrpc, '2.0');
    assert.equal(response.id, id);
    assert.equal(response.error, undefined);
    return response.result;
  }
  async function call(name, args) {
    const reply = await request('tools/call', { name, arguments: args });
    const value = reply.structuredContent;
    assert.deepEqual(JSON.parse(reply.content[0].text), value);
    if (reply.isError) throw Object.assign(new Error(value.error), { code: value.error });
    return value;
  }
  async function wait({ session_id }) {
    assert.equal(typeof session_id, 'string');
    const deadline = performance.now() + grant.budget.timeout_ms + 2000;
    while (performance.now() < deadline) {
      const report = await call('get_analysis_result', { session_id });
      assert.equal(report.session_id, session_id);
      if (terminal.has(report.status)) return report;
      assert.ok(['queued', 'running', 'verifying'].includes(report.status));
      await sleep(1);
    }
    assert.fail(`MCP terminal result timed out for ${session_id}`);
  }
  try {
    const protocolVersion = '2025-11-25';
    assert.equal((await request('initialize', { protocolVersion, capabilities: {},
      clientInfo: { name: 'trace-replay', version: '1' } })).protocolVersion, protocolVersion);
    send({ method: 'notifications/initialized' });
    return await run({
      start: async goal => wait(await call('start_analysis', goal)),
      replay: async ({ session_id }) => wait(await call('replay_analysis', { session_id })),
      async evidence({ session_id }, evidence_id) {
        const reply = await call('get_analysis_evidence', { session_id, evidence_id });
        assert.equal(reply.session_id, session_id);
        return reply.evidence;
      },
    });
  } finally {
    input.end();
    try { await serving; } finally {
      lines.close();
      output.end();
      await server.close();
    }
  }
}

function expectedPaths({ claims = [], remainders = [], quality, series }) {
  const paths = [...claims.map((_, i) => `/claims/${i}`), ...remainders.map((_, i) => `/remainders/${i}`)];
  if (quality) paths.push('/quality', ...quality.dimensions.map((_, i) => `/quality/dimensions/${i}`));
  if (series) paths.push('/series');
  if (series?.trend) paths.push('/series/trend');
  return paths;
}

async function checkTask(entry, route, read, totals) {
  const grant = { ...policy, ...entry.grant, dataset: model, retain_for_replay: true,
    allow_ratio_contributions: entry.allow_ratio_contributions };
  const { goal, expected } = entry;
  let reads = 0;
  return route(grant, (...args) => { reads++; return read(...args); }, async api => {
    if (expected.status === 'rejected') {
      assert.equal(expected.error, 'ACCESS_DENIED');
      assert.ok(Object.hasOwn(definition.metrics, goal.metric) && grant.metrics.includes(goal.metric));
      assert.equal(goal.allowed_dimensions.length, 1);
      const [dimension] = goal.allowed_dimensions;
      assert.ok(Object.hasOwn(definition.dimensions, dimension) && !grant.dimensions.includes(dimension));
      // MCP conceals the existence of a denied dimension. Only normalize
      // the code after verifying the exact registered name and missing grant.
      await assert.rejects(api.start(goal), { code: route === withMcp ? 'UNKNOWN_DIMENSION' : expected.error });
      assert.equal(reads, 0);
      return expected.error;
    }

    const original = await api.start(goal);
    assert.equal(original.status, expected.status, entry.id);
    assert.equal(reads, expected.queries, entry.id);
    if (original.status === 'failed' || original.status === 'cancelled') {
      assert.equal(original.error, expected.error);
      assert.equal(original.result, undefined);
      await assert.rejects(api.replay(original), { code: 'REPLAY_UNAVAILABLE' });
      assert.equal(reads, expected.queries);
      return original.error;
    }

    async function verify(session) {
      const before = reads;
      const grade = gradeAnswer(entry, projectAnswer(JSON.parse(JSON.stringify(session))));
      assert.equal(grade.correct, true, entry.id + ': ' + grade.reason);
      const { evidence, manifest, claim_graph } = session.result;
      assert.equal(manifest.replay_unavailable, undefined);
      assert.equal(session.budget_usage.queries, expected.queries);
      assert.deepEqual(claim_graph.map(node => node.path), expectedPaths(expected), entry.id);
      assert.equal(evidence.length, expected.queries);
      assert.equal(new Set(evidence.map(record => record.evidence_id)).size, evidence.length);
      for (const record of evidence) {
        assert.equal(record.manifest_ref, manifest.manifest_id);
        assert.deepEqual(await api.evidence(session, record.evidence_id), record);
        totals.lookups++;
      }
      assert.equal(reads, before, 'metadata lookup issued a read');
      totals.nodes += claim_graph.length;
    }

    await verify(original);
    assert.equal(original.result.manifest.replay_of, undefined);
    const replay = await api.replay(original);
    assert.equal(replay.status, original.status);
    assert.equal(reads, 2 * expected.queries, entry.id);
    await verify(replay);
    assert.notEqual(replay.session_id, original.session_id);
    assert.deepEqual(replay.request, original.request);
    assert.deepEqual(replay.result.claim_graph, original.result.claim_graph);
    const { manifest, evidence } = replay.result;
    assert.equal(manifest.replay_of, original.session_id);
    assert.notEqual(manifest.manifest_id, original.result.manifest.manifest_id);
    for (const key of ['plan_fingerprint', 'result_fingerprint']) {
      assert.match(manifest[key], /^[a-f0-9]{64}$/);
      assert.equal(manifest[key], original.result.manifest[key]);
    }
    for (const [i, record] of evidence.entries()) {
      const previous = original.result.evidence[i];
      assert.notEqual(record.query_id, previous.query_id);
      assert.notEqual(record.evidence_id, previous.evidence_id);
      assert.equal(record.query_fingerprint, previous.query_fingerprint);
    }
    totals.replayed++;
    totals.replay_reads += reads - expected.queries;
    return manifest.result_fingerprint;
  });
}

for (const preview of [false, true]) {
  const fixture = salesFixture(preview);
  test('authorized SDK and MCP stdio replay of ' + fixture.identity.version, async t => {
    const counts = () => ({ replayed: 0, replay_reads: 0, nodes: 0, lookups: 0 });
    const sdk = counts(), mcp = counts();
    await withFixture(engine, fixture.seedSql, file => withDirect(engine, file, async read => {
      for (const entry of fixture.cases) {
        const direct = await checkTask(entry, withSdk, read, sdk);
        const wire = await checkTask(entry, withMcp, read, mcp);
        assert.equal(wire, direct, entry.id);
      }
    }));
    assert.deepEqual(mcp, sdk);
    assert.equal(sdk.replayed, preview ? 184 : 120);
    assert.equal(sdk.replay_reads, preview ? 880 : 514);
    assert.equal(sdk.lookups, 2 * sdk.replay_reads);
    t.diagnostic(JSON.stringify({ sdk, mcp }));
  });
}
