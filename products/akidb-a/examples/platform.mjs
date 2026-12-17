// Licensed under the Apache License, Version 2.0.

// End-to-end check on a disposable corpus and two private snapshot files.
// Nothing from this example is registered as a tool for an agent.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { analyzeRunsWithEvidence } from 'akidb-a';
import { loadEngine, withDirect, withFixture, withOwner } from '../test/support/duckdb.mjs';
import { expected, request, table } from '../test/support/runs.mjs';
import { preflightPlatformSources } from './platform-freshness.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const { values } = parseArgs({ options: { 'ax-bi': { type: 'boolean' }, binary: { type: 'string' } } });
const engine = loadEngine(values['ax-bi']);
const open = values['ax-bi'] ? withOwner : withDirect;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const maxGapMs = 5 * 60_000;
const maxAgeMs = 5 * 60_000;
const snapshotExample = ['--quiet', '--locked', '--manifest-path', 'products/akidb-s/Cargo.toml',
  '--example', 'analytics_snapshot'];

// Build before observing either source so a cold Rust compile does not age a citation.
execFileSync('cargo', ['build', ...snapshotExample], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });

// R uses a real local server and deterministic test embeddings. Capture
// only IDs, versions, digests and byte ranges from verified BM25 hits.
const args = ['-B', 'scripts/qa_adoption.py', '--include-run-references'];
if (values.binary) args.push('--binary', values.binary);
const receipt = JSON.parse(execFileSync('python3', args, { cwd: root, encoding: 'utf8' }));
assert.equal(receipt.ok, true);
const pack = receipt.run_references;
assert.equal(pack.items.length, 2);
const document = readFileSync(new URL('../../../contracts/fixtures/adoption/documents/runbook.md', import.meta.url));
const retrieved = new Map(pack.items.map(item => [item.chunk_id, item]));
const retrieval = { snapshot_id: 'akidb-r/' + digest(JSON.stringify(pack)), observed_at: pack.observed_at };

// S commits two references alongside the first run. It returns authorized
// rows from a verified SQLite backup and a separate Turso SQLite export.
const exportsJson = execFileSync('cargo', ['run', ...snapshotExample], {
  cwd: root, input: JSON.stringify(pack.items), encoding: 'utf8',
});
const reportTime = new Date().toISOString();
const facts = JSON.parse(exportsJson);
assert.deepEqual(facts.map(s => [s.engine, s.cutoff_revision]), [['sqlite', '2'], ['turso', '3']]);

function snapshotFor(source) {
  const { observed_ms } = source.marker;
  assert.ok(Number.isSafeInteger(observed_ms) && observed_ms >= 0);
  return { id: 'akidb-s/' + source.engine + '/' + digest(JSON.stringify(source)),
    observed_at: new Date(observed_ms).toISOString(),
    cutoff_revision: BigInt(source.cutoff_revision), complete: true };
}

async function stage(connection, source) {
  (await connection.run(table)).closeSync();
  for (const row of source.runs) {
    const bindings = [source.workspace_id, row.run_id, BigInt(row.revision), row.agent_id,
      row.model_id, row.completed_at, row.outcome];
    (await connection.run('INSERT INTO agent_runs VALUES (?, ?, ?, ?, ?, ?::TIMESTAMP, ?)', bindings)).closeSync();
  }
}

// A fixed synthetic reader has access to two recorded passages for run 1.
// The SDK checks run membership against the authorized DuckDB chart population.
const permitted = (id, run) => id === pack.items[0].document_id && run === '1';
function analyzeReport(source, snapshot, read, { references = source.references, bytes = document,
  allow = permitted, evidenceWorkspace = source.workspace_id } = {}) {
  const recorded = new Map(source.references.map(reference => [reference.chunk_id, reference]));
  return analyzeRunsWithEvidence({ request: { ...request, rollup: true },
    evidence: { fact_snapshot_id: snapshot.id, references } }, {
    max_gap_ms: maxGapMs,
    authorize(plan, _signal, operation) {
      if (operation !== 'analyze' || source.workspace_id !== 'cedar' || plan.period.start !== request.period.start ||
          plan.period.end_exclusive !== request.period.end_exclusive) return null;
      return {
        workspace_id: source.workspace_id, metrics: ['success_rate', 'run_count'], dimensions: ['model_id'],
        budget: { timeout_ms: 30_000, max_rows: 1000, max_bytes: 65536 }, snapshot, read,
      };
    },
    authorizeEvidence(evidence) {
      if (evidence.references.length !== 2) return null;
      return {
        workspace_id: evidenceWorkspace, retrieval,
        facts: { snapshot_id: snapshot.id, cutoff_revision: snapshot.cutoff_revision,
          observed_at: snapshot.observed_at, complete: true },
        resolve(ref) {
          if (!allow(ref.document_id, ref.run_id)) return null;
          const reference = recorded.get(ref.chunk_id);
          return reference ? { reference, document: bytes } : null;
        },
      };
    },
  });
}

async function checkRejections(source, snapshot, read) {
  const [a, b] = source.references;
  const reject = (options, code) => assert.rejects(analyzeReport(source, snapshot, read, options), { code });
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
  await reject({ allow: () => false }, 'ACCESS_DENIED');
  await reject({ bytes: Buffer.concat([document, Buffer.from('edit')]) }, 'INVALID_SOURCE');
  await reject({ evidenceWorkspace: 'other' }, 'ACCESS_DENIED');
}

const reports = [];
for (const source of facts) {
  assert.doesNotMatch(JSON.stringify(source), /private/);
  assert.equal(source.workspace_id, 'cedar');
  assert.equal(source.runs.length, 12);
  for (const { run_id, ...reference } of source.references) {
    assert.equal(run_id, '1');
    assert.deepEqual(reference, retrieved.get(reference.chunk_id));
  }
  const snapshot = snapshotFor(source);
  const freshness = preflightPlatformSources({ period: request.period, coverage: source.marker.coverage,
    facts: snapshot, retrieval, as_of: reportTime, max_age_ms: maxAgeMs });
  const { chart, evidence, manifest } = await withFixture(engine, connection => stage(connection, source),
    file => open(engine, file, async read => {
      const report = await analyzeReport(source, snapshot, read);
      await checkRejections(source, snapshot, read);
      return report;
    }));
  // Keep the citations in the negative fixture but leave their run out of DuckDB.
  const missing = { ...source, runs: source.runs.filter(row => row.run_id !== '1') };
  const missingSnapshot = { ...snapshot, id: 'fixture-missing-run/' + source.engine };
  await withFixture(engine, connection => stage(connection, missing), file => open(engine, file, read =>
    assert.rejects(analyzeReport(missing, missingSnapshot, read), { code: 'ACCESS_DENIED' })));
  assert.deepEqual(chart.rows, [
    ...expected.map(row => ({ ...row, grouping_id: '0' })),
    { model_id: null, grouping_id: '1', success_rate: '0.20000000', run_count: '10' },
  ]);
  assert.equal(chart.source.cutoff_revision, source.cutoff_revision);
  assert.deepEqual(chart.evidence, []);
  assert.deepEqual(evidence.references, source.references);
  assert.equal(evidence.common_cutoff, false);
  assert.equal(BigInt(evidence.gap_ns), BigInt(freshness.facts_age_ns) - BigInt(freshness.retrieval_age_ns));
  assert.equal(manifest.version, 1);
  assert.equal(manifest.fact_snapshot_id, chart.source.snapshot_id);
  assert.equal(manifest.cutoff_revision, chart.source.cutoff_revision);
  assert.equal(manifest.join_key, 'run_id');
  assert.equal(manifest.cardinality, 'one_to_many');
  assert.equal(manifest.max_gap_ms, maxGapMs);
  assert.equal(manifest.common_cutoff, false);
  assert.match(manifest.query_fingerprint, /^[0-9a-f]{64}$/);
  assert.match(manifest.result_fingerprint, /^[0-9a-f]{64}$/);
  reports.push({ engine: source.engine, source: chart.source, rows: chart.rows, evidence, manifest, freshness });
}
assert.deepEqual(reports[0].rows, reports[1].rows);
console.log(JSON.stringify(reports, null, 2));
