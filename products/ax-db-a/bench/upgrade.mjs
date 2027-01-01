// Licensed under the Apache License, Version 2.0.

// Rehearse replacing the count compiler with an authorized catalog request
// and returning to the previous read route on an unchanged chart file.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { analyze, createAnalyticsRuntime, registerDataset } from '../index.mjs';
import { bindings, canonicalCounts, combined, countFixture, expectedCounts } from '../test/support/counts.mjs';
import { limits, loadEngine, withDirect, withFixture, withOwner } from '../test/support/duckdb.mjs';
import { qualificationManifest } from '../scripts/qualification-manifest.mjs';
import { isPinnedEngine, loadedNative, nativeSource } from '../scripts/native-engine.mjs';

const { values } = parseArgs({ options: { 'ax-bi': { type: 'boolean' } } });
const digest = data => createHash('sha256').update(data).digest('hex');
const previousCommit = '001021e6b4b7065780a3e35b4ec3ed95fc1afa32';
const previousSha256 = 'bdc31bbb8ecae74634758e36f02c0690ce6ffe808eeb0f877e4b03858559115f';
const previous = execFileSync('git', ['cat-file', 'blob', previousCommit + ':products/akidb-a/index.mjs'], {
  cwd: new URL('..', import.meta.url),
});
assert.equal(digest(previous), previousSha256, 'Unexpected AkiDB-A v0.1.0 entry point');
const legacy = await import('data:text/javascript;base64,' + previous.toString('base64'));
const legacySQL = legacy.compileCountRollup({
  sourceSql: 'SELECT model_id, outcome FROM runs WHERE workspace_id = ? AND id >= ?',
  dimensions: ['model_id', 'outcome'], groupingSets: [['model_id', 'outcome'], ['model_id'], []],
});
const model = registerDataset({
  dataset: 'runs', version: 1, grain: ['workspace_id', 'id'],
  columns: {
    workspace_id: { type: 'VARCHAR', nullable: false }, id: { type: 'BIGINT', nullable: false },
    model_id: { type: 'VARCHAR', nullable: true }, outcome: { type: 'VARCHAR', nullable: true },
  },
  dimensions: { model_id: { column: 'model_id', version: 1 }, outcome: { column: 'outcome', version: 1 } },
  metrics: { row_count: { version: 1, aggregation: 'count', unit: 'runs' } },
});
const plan = {
  dataset: 'runs', version: 1, mode: 'exact', grouping: 'rollup',
  group_by: ['model_id', 'outcome'], metrics: ['row_count'], budget: { max_rows: 10000, timeout_ms: 30000 },
};
const size = 100_000;
const seed = countFixture(size);
const expected = expectedCounts(size);
const engine = loadEngine(values['ax-bi']);
const { sdk_sha256, package_lock_sha256 } = qualificationManifest();
const report = {
  sdk_sha256, package_lock_sha256,
  workload: 'count-chart-upgrade-v1', started: new Date().toISOString(),
  versions: { node: process.version, ...engine.versions,
    candidate: JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version,
    local_host_sha256: digest(await readFile(new URL('../src/local.mjs', import.meta.url))),
    driver_sha256: digest(await readFile(new URL(import.meta.url))),
    previous: '0.1.0', previous_commit: previousCommit, previous_sha256: previousSha256 },
  limits, source_rows: size, seed_sha256: digest(seed), expected_rows: expected.length,
  expected_sha256: digest(expected.join('\n')), routes: {}, verified: false,
};

async function rehearse(open, file) {
  const before = digest(await readFile(file));
  const previousRead = () => open(engine, file, async read => {
    const answer = canonicalCounts(await read(legacySQL, bindings), size);
    assert.deepEqual(answer, expected);
    return digest(answer.join('\n'));
  });
  const original = await previousRead();
  const candidate = await open(engine, file, async read => {
    assert.deepEqual(canonicalCounts(await read(combined, bindings), size), expected);
    const runtime = createAnalyticsRuntime({ cache_bytes: 8 * 1024 * 1024 });
    let allowed = true;
    let reads = 0;
    let grants = 0;
    const host = runtime.host({
      authorize() {
        grants++;
        if (!allowed) return null;
        return {
          workspace_id: bindings[0], dataset: model, metrics: plan.metrics, dimensions: plan.group_by,
          profiles: [], constraints: [{ column: 'id', op: 'gte', value: String(bindings[1]) }],
          snapshot: { id: 'upgrade-fixture', observed_at: report.started, complete: true },
          budget: { ...plan.budget, max_bytes: 8 * 1024 * 1024 },
          reuse: { principal_id: 'reader', policy_version: '1', source_version: '1', data_revision: '1' },
          read(...args) { reads++; return read(...args); },
        };
      },
    });
    try {
      for (const cache of ['miss', 'hit']) {
        const result = await analyze(model, plan, host);
        assert.equal(result.cache, cache);
        const rows = result.rows.map(row => ({
          ...row, row_count: BigInt(row.row_count), grouping_id: BigInt(row.grouping_id),
        }));
        assert.deepEqual(canonicalCounts(rows, size), expected);
      }
      allowed = false;
      await assert.rejects(analyze(model, plan, host), { code: 'ACCESS_DENIED' });
      assert.equal(grants, 3);
      assert.equal(reads, 1);
      assert.equal(runtime.health().cache_entries, 0);
    } finally {
      await runtime.close();
    }
    return { grants, reads, intentional_denials: 1, runtime: runtime.health() };
  });
  // Reversion is a separate, authorized maintenance step. Never route
  // the previous denied request to the older SQL compiler.
  const rollback = await previousRead();
  assert.equal(original, rollback);
  assert.equal(digest(await readFile(file)), before);
  return { original, candidate, rollback, unchanged_file: true, verified: true };
}

try {
  await withFixture(engine, seed, async file => {
    const source = await withDirect(engine, file, read => nativeSource(read, engine.api.version()));
    report.versions.native = loadedNative(source);
    report.pinned_engine = isPinnedEngine(report.versions.native);
    report.routes.direct = await rehearse(withDirect, file);
    if (values['ax-bi']) {
      const owner = resolve(process.env.AX_BI_ROOT, 'ax-bi-services/dist/native/localDuckDbOwner.js');
      report.versions.owner_sha256 = digest(await readFile(owner));
      report.routes.owner = await rehearse(withOwner, file);
    }
  });
  const after = qualificationManifest();
  assert.deepEqual(loadedNative(report.versions.native.source_id), report.versions.native);
  assert.equal(after.sdk_sha256, sdk_sha256);
  assert.equal(after.package_lock_sha256, package_lock_sha256);
  report.verified = true;
} finally {
  report.finished = new Date().toISOString();
  console.log(JSON.stringify(report));
}
