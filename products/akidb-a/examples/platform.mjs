// Licensed under the Apache License, Version 2.0.

// End-to-end check on a disposable corpus and two private snapshot files.
// Nothing from this example is registered as a tool for an agent.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { analyzeRuns } from 'akidb-a';
import { loadEngine, withDirect, withFixture, withOwner } from '../test/support/duckdb.mjs';
import { expected, request, table } from '../test/support/runs.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const { values } = parseArgs({ options: { 'ax-bi': { type: 'boolean' }, binary: { type: 'string' } } });
const engine = loadEngine(values['ax-bi']);
const open = values['ax-bi'] ? withOwner : withDirect;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const document = readFileSync(new URL('../../../contracts/fixtures/adoption/documents/runbook.md', import.meta.url));

// R uses a real local server and deterministic test embeddings. Capture
// only IDs, versions, digests and byte ranges from verified BM25 hits.
const args = ['-B', 'scripts/qa_adoption.py', '--include-run-references'];
if (values.binary) args.push('--binary', values.binary);
const receipt = JSON.parse(execFileSync('python3', args, { cwd: root, encoding: 'utf8' }));
assert.equal(receipt.ok, true);
const pack = receipt.run_references;
assert.equal(pack.items.length, 2);
const recorded = new Map(pack.items.map(item => [item.chunk_id, { run_id: '1', ...item }]));

// S commits two references alongside the first run. It returns authorized
// rows from a verified SQLite backup and a separate Turso SQLite export.
const facts = JSON.parse(execFileSync('cargo', [
  'run', '--quiet', '--locked', '--manifest-path', 'products/akidb-s/Cargo.toml',
  '--example', 'analytics_snapshot',
], { cwd: root, input: JSON.stringify(pack.items), encoding: 'utf8' }));
assert.deepEqual(facts.map(s => [s.engine, s.cutoff_revision]), [['sqlite', '2'], ['turso', '3']]);

async function stage(connection, source) {
  (await connection.run(table)).closeSync();
  for (const row of source.runs) {
    const bindings = [source.workspace_id, row.run_id, BigInt(row.revision), row.agent_id,
      row.model_id, row.completed_at, row.outcome];
    (await connection.run('INSERT INTO agent_runs VALUES (?, ?, ?, ?, ?, ?::TIMESTAMP, ?)', bindings)).closeSync();
  }
}

// This application has one known document, a two-reference limit and a
// single authorized reader. Resolve only after aggregation. Fail closed
// if this chart requires a reference that is missing, changed or revoked.
function references(source, bytes, permitted) {
  if (source.workspace_id !== 'cedar' || !Array.isArray(source.references) ||
      source.references.length !== 2) throw new Error('wrong scope');
  const version = digest(bytes);
  const used = new Set();
  return source.references.map(ref => {
    if (!ref || !permitted(ref.document_id, ref.run_id)) throw new Error('access denied');
    const original = recorded.get(ref.chunk_id);
    if (!original || used.has(ref.chunk_id)) throw new Error('missing or repeated reference');
    const { start_offset: start, end_offset: end } = ref;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start < 0 || end <= start || end > bytes.length) throw new Error('invalid byte range');
    if (!isDeepStrictEqual(ref, original)) throw new Error('changed reference');
    if (version !== ref.document_version || digest(bytes.subarray(start, end)) !== ref.content_hash) {
      throw new Error('changed document');
    }
    // This fixture records the decision on the only delivery of run 1.
    const states = source.runs.filter(row => row.run_id === ref.run_id);
    if (states.length !== 1 || states[0].outcome !== 'succeeded' ||
        BigInt(states[0].revision) > BigInt(source.cutoff_revision) ||
        states[0].completed_at < request.period.start || states[0].completed_at >= request.period.end_exclusive) {
      throw new Error('unconfirmed run');
    }
    used.add(ref.chunk_id);
    return { ...ref };
  });
}

const permitted = (id, run) => id === pack.items[0].document_id && run === '1';
function checkRejections(source) {
  const [a, b] = source.references;
  const resolve = refs => references({ ...source, references: refs }, document, permitted);
  for (const refs of [null, [a], [a, b, a]]) assert.throws(() => resolve(refs), /wrong scope/);
  assert.throws(() => resolve([a, a]), /repeated reference/);
  assert.throws(() => resolve([{ ...a, chunk_id: 'unknown' }, b]), /missing/);
  assert.throws(() => resolve([{ ...a, content_hash: b.content_hash }, b]), /changed reference/);
  for (const change of [{ start_offset: a.end_offset }, { end_offset: document.length + 1 }, { start_offset: '28' }]) {
    assert.throws(() => resolve([{ ...a, ...change }, b]), /invalid byte range/);
  }
  for (const run_id of ['2', 1]) assert.throws(() => resolve([{ ...a, run_id }, b]), /access denied/);
  const absent = { ...source, runs: source.runs.filter(row => row.run_id !== '1') };
  assert.throws(() => references(absent, document, permitted), /unconfirmed run/);
  assert.throws(() => references(source, document, () => false), /access denied/);
  assert.throws(() => references(source, Buffer.concat([document, Buffer.from('edit')]), permitted), /changed document/);
  assert.throws(() => references({ ...source, workspace_id: 'other' }, document, permitted), /wrong scope/);
}

const reports = [];
for (const source of facts) {
  assert.doesNotMatch(JSON.stringify(source), /private/);
  assert.equal(source.workspace_id, 'cedar');
  assert.equal(source.runs.length, 12);
  const snapshot = {
    id: 'akidb-s/' + source.engine + '/' + digest(JSON.stringify(source)),
    cutoff_revision: BigInt(source.cutoff_revision), observed_at: new Date().toISOString(), complete: true,
  };
  const chart = await withFixture(engine, connection => stage(connection, source),
    file => open(engine, file, read => analyzeRuns({ ...request, rollup: true }, {
      authorize(plan, signal, operation) {
        if (operation !== 'analyze' || plan.period.start !== '2026-11-01' ||
            plan.period.end_exclusive !== '2026-12-01') return null;
        return {
          workspace_id: 'cedar', metrics: ['success_rate', 'run_count'], dimensions: ['model_id'],
          budget: { timeout_ms: 30_000, max_rows: 1000, max_bytes: 65536 }, snapshot, read,
        };
      },
    })));
  const baseline = structuredClone(chart.rows);
  const evidence = references(source, document, permitted);
  checkRejections(source);
  assert.deepEqual(chart.rows, baseline);
  assert.deepEqual(chart.rows, [
    ...expected.map(row => ({ ...row, grouping_id: '0' })),
    { model_id: null, grouping_id: '1', success_rate: '0.20000000', run_count: '10' },
  ]);
  reports.push({
    engine: source.engine, source: chart.source, rows: chart.rows,
    evidence: { observed_at: pack.observed_at, common_cutoff: false, references: evidence },
  });
}
assert.deepEqual(reports[0].rows, reports[1].rows);
console.log(JSON.stringify(reports, null, 2));
