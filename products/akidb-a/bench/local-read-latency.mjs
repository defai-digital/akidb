// Licensed under the Apache License, Version 2.0.

// Compare two trusted local owners with the same SDK, driver and database.
// Each arm keeps one serial connection. Every request includes authorization,
// one SQL execution and result conversion, with result reuse disabled.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { analyzeRuns } from '../index.mjs';
import { loadedNative, nativeSource } from '../scripts/native-engine.mjs';
import { limits, loadEngine, withFixture } from '../test/support/duckdb.mjs';
import { expected, host, request, seed, table } from '../test/support/runs.mjs';

const { values: { reference, reverse } } = parseArgs({ options: {
  reference: { type: 'string' }, reverse: { type: 'boolean', default: false },
} });
assert.ok(reference, 'Supply --reference <path to the reference products/akidb-a directory>');
const roots = [pathToFileURL(resolve(reference, 'index.mjs')), new URL('../index.mjs', import.meta.url)];
const digest = value => createHash('sha256').update(value).digest('hex');
const arms = [];
const first = Number(reverse);
for (const i of [first, 1 - first]) {
  const { qualificationManifest } = await import(new URL('scripts/qualification-manifest.mjs', roots[i]));
  const manifest = qualificationManifest();
  const { ['src/local.mjs']: owner, ...rest } = manifest.files;
  assert.match(owner, /^[a-f0-9]{64}$/);
  const local = await import(new URL('src/local.mjs', roots[i]));
  assert.deepEqual(local.limits, limits);
  arms[i] = { open: local.withLocalRead, hash: manifest.sdk_sha256, owner, rest };
}
assert.notEqual(arms[0].owner, arms[1].owner);
assert.deepEqual(arms[0].rest, arms[1].rest);

const cedar = { plan: request, workspace: 'cedar', rows: expected };
const foreign = { ...cedar, workspace: 'CEDAR',
  rows: [{ model_id: 'foreign', success_rate: '0.00000000', run_count: '1' }] };
const workloads = [
  { name: 'workspace', sql: seed, cases: [cedar, cedar, foreign, foreign] },
  { name: 'bulk', sql: table + `INSERT INTO agent_runs
      SELECT 'cedar', i, 1, 'ops', IF(i % 10 < 8, 'A', 'B'), '2026-11-02',
             IF(i % 5 = 0, 'failed', 'succeeded') FROM range(10000) AS r(i)`,
    cases: [{ ...cedar, rows: [
      { model_id: 'A', success_rate: '0.75000000', run_count: '8000' },
      { model_id: 'B', success_rate: '1.00000000', run_count: '2000' },
    ] }] },
  // Cycle through three distinct statements to exceed the two-handle limit.
  { name: 'rotation', sql: seed, cases: [
    cedar,
    { ...cedar, plan: { ...request, group_by: ['agent_id'] },
      rows: [{ agent_id: 'ops', success_rate: '0.20000000', run_count: '10' }] },
    { ...cedar, plan: { ...request, rollup: true }, rows: [
      ...expected.map(row => ({ ...row, grouping_id: '0' })),
      { model_id: null, grouping_id: '1', success_rate: '0.20000000', run_count: '10' },
    ] },
  ] },
];

async function measure(read, { plan, workspace, rows }) {
  let grants = 0, queries = 0;
  const permit = host((...args) => {
    queries++;
    return read(...args);
  }, { workspace_id: workspace });
  const owner = { signal: new AbortController().signal, authorize() {
    grants++;
    return permit.authorize();
  } };
  const start = process.hrtime.bigint();
  const result = await analyzeRuns(plan, owner);
  const elapsed = Number(process.hrtime.bigint() - start);
  assert.equal(grants, 1);
  assert.equal(queries, 1);
  assert.equal(result.cache, 'disabled');
  assert.equal(result.exact, true);
  assert.deepEqual(result.rows, rows);
  return elapsed;
}

const engine = loadEngine();
const warmup = 10, pairs = 60, results = [];
let native;
for (const { name, sql, cases } of workloads) {
  const samples_ns = [];
  await withFixture(engine, sql, file => arms[first].open(engine, file, a =>
    arms[1 - first].open(engine, file, async b => {
      const reads = reverse ? [b, a] : [a, b];
      for (const read of reads) {
        const id = await nativeSource(read, engine.api.version());
        native ??= loadedNative(id);
        assert.equal(id, native.source_id);
      }
      for (let i = -warmup; i < pairs; i++) {
        const turn = first ^ (i & 1);
        const goal = cases[(i + warmup) % cases.length];
        const row = [];
        row[turn] = await measure(reads[turn], goal);
        row[1 - turn] = await measure(reads[1 - turn], goal);
        if (i >= 0) samples_ns.push(row);
      }
    })));
  results.push({ name, fixture: digest(sql), answers: digest(JSON.stringify(cases)), samples_ns });
}
console.log(JSON.stringify({ node: process.version, arch: process.arch, platform: process.platform,
  sdk_sha256: arms.map(arm => arm.hash), owner_sha256: arms.map(arm => arm.owner), native, limits,
  warmup, pairs, reverse, columns: ['reference', 'candidate'], results }));
