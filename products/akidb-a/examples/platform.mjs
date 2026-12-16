// Licensed under the Apache License, Version 2.0.

// End-to-end check on a disposable corpus and two private snapshot files.
// Nothing from this example is registered as a tool for an agent.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { analyzeRuns, verifyRunEvidence } from 'akidb-a';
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
function references(source, snapshot, bytes, permitted) {
  const fact_snapshot_id = snapshot.id;
  return verifyRunEvidence({ fact_snapshot_id, references: source.references }, {
    authorize({ references }) {
      if (source.workspace_id !== 'cedar' || references.length !== 2) return null;
      return {
        workspace_id: 'cedar',
        facts: { snapshot_id: snapshot.id, observed_at: snapshot.observed_at, complete: true },
        retrieval: { snapshot_id: 'akidb-r/' + digest(JSON.stringify(pack)), observed_at: pack.observed_at },
        resolve(ref) {
          if (!permitted(ref.document_id, ref.run_id)) return null;
          const reference = recorded.get(ref.chunk_id);
          // The fixture records the decision on the only delivery of run 1.
          const states = source.runs.filter(row => row.run_id === ref.run_id);
          if (!reference || states.length !== 1 || states[0].outcome !== 'succeeded' ||
              BigInt(states[0].revision) > snapshot.cutoff_revision ||
              states[0].completed_at < request.period.start ||
              states[0].completed_at >= request.period.end_exclusive) return null;
          return { reference, document: bytes };
        },
      };
    },
  });
}

const permitted = (id, run) => id === pack.items[0].document_id && run === '1';
async function checkRejections(source, snapshot) {
  const [a, b] = source.references;
  const reject = (change, code, bytes = document, allow = permitted) =>
    assert.rejects(references({ ...source, ...change }, snapshot, bytes, allow), { code });
  for (const references of [null, [a, a], [{ ...a, run_id: 1 }, b],
    [{ ...a, start_offset: '28' }, b], [{ ...a, start_offset: a.end_offset }, b]]) {
    await reject({ references }, 'INVALID_REQUEST');
  }
  for (const references of [[a], [{ ...a, chunk_id: 'unknown' }, b], [{ ...a, run_id: '2' }, b]]) {
    await reject({ references }, 'ACCESS_DENIED');
  }
  for (const change of [{ content_hash: b.content_hash }, { end_offset: document.length + 1 }]) {
    await reject({ references: [{ ...a, ...change }, b] }, 'INVALID_SOURCE');
  }
  await reject({ runs: source.runs.filter(row => row.run_id !== '1') }, 'ACCESS_DENIED');
  await reject({}, 'ACCESS_DENIED', document, () => false);
  await reject({}, 'INVALID_SOURCE', Buffer.concat([document, Buffer.from('edit')]));
  await reject({ workspace_id: 'other' }, 'ACCESS_DENIED');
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
  const evidence = await references(source, snapshot, document, permitted);
  await checkRejections(source, snapshot);
  assert.deepEqual(chart.rows, baseline);
  assert.deepEqual(chart.rows, [
    ...expected.map(row => ({ ...row, grouping_id: '0' })),
    { model_id: null, grouping_id: '1', success_rate: '0.20000000', run_count: '10' },
  ]);
  reports.push({
    engine: source.engine, source: chart.source, rows: chart.rows,
    evidence,
  });
}
assert.deepEqual(reports[0].rows, reports[1].rows);
console.log(JSON.stringify(reports, null, 2));
