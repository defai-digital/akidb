// Licensed under the Apache License, Version 2.0.

// Compare two trusted SDK trees that differ only in the trend estimator.
// Both use one warmed, read-only owner and a fresh uncached runtime per call.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isPinnedEngine, loadedNative, nativeSource } from '../scripts/native-engine.mjs';
import { limits, loadEngine, withDirect, withFixture } from '../test/support/duckdb.mjs';

const { values: { reference, reverse } } = parseArgs({ options: {
  reference: { type: 'string' }, reverse: { type: 'boolean', default: false },
} });
assert.ok(reference, 'Supply --reference <path to the reference products/akidb-a directory>');
const roots = [pathToFileURL(resolve(reference, 'index.mjs')), new URL('../index.mjs', import.meta.url)];
const sha256 = value => createHash('sha256').update(value).digest('hex');
const arms = [];
for (const i of reverse ? [1, 0] : [0, 1]) {
  const { qualificationManifest } = await import(new URL('scripts/qualification-manifest.mjs', roots[i]));
  const manifest = qualificationManifest();
  const { ['src/trend.mjs']: trend, ...rest } = manifest.files;
  assert.match(trend, /^[a-f0-9]{64}$/);
  arms[i] = { sdk: await import(roots[i]), hash: manifest.sdk_sha256, trend, rest };
}
assert.notEqual(arms[0].trend, arms[1].trend);
assert.deepEqual(arms[0].rest, arms[1].rest);

const day = i => new Date(Date.UTC(2022, 0, i + 1)).toISOString().slice(0, 10);
const baseline = ['10.00', '10.10', '10.20', '10.30', '10.40'];
let seed = 909281;
const amounts = Array.from({ length: 1000 }, (_, i) => {
  if (i < baseline.length) return baseline[i];
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return ((900 + seed % 240 + Math.floor(i / 7) + (i === 731 ? 3000 : 0)) / 100).toFixed(2);
});
const assessment = amounts.slice(baseline.length).map(Number);
const slopes = [];
for (let i = 0; i < assessment.length; i++) {
  for (let j = i + 1; j < assessment.length; j++) slopes.push((assessment[j] - assessment[i]) / (j - i));
}
assert.equal(slopes.length, 494_515);
const oracle = { pairs: slopes.length, slope_per_bucket: slopes.sort((a, b) => a - b)[slopes.length >> 1] };
const rows = amounts.map((amount, i) => `('cedar',${i + 1},'${day(i)}',true,'East',${amount})`);
const sql = `CREATE TABLE sales(workspace_id VARCHAR COLLATE NOCASE, id BIGINT, sold_on DATE, paid BOOLEAN, region VARCHAR, amount DECIMAL(24,2));
INSERT INTO sales VALUES ${rows.join(',')},
('CEDAR',9998,'${day(5)}',true,'East',100000),('cedar',9999,'${day(5)}',false,'East',100000);`;
const required = type => ({ type, nullable: false });
const span = (start, end) => ({ start: day(start), end_exclusive: day(end) });
const goal = { goal: 'discover_anomaly', dataset: 'sales', metric: 'revenue', time_dimension: 'day',
  baseline_period: span(0, 5), period: span(5, 1000) };
for (const arm of arms) {
  arm.model = arm.sdk.registerDataset({
    dataset: 'sales', version: 1, grain: ['workspace_id', 'id'], time_field: 'sold_on',
    columns: { workspace_id: required('VARCHAR'), id: required('BIGINT'), sold_on: required('DATE'),
      paid: required('BOOLEAN'), region: required('VARCHAR'), amount: { type: 'DECIMAL(24,2)', nullable: true } },
    dimensions: { day: { column: 'sold_on', bucket: 'day', version: 1 } },
    metrics: { revenue: { aggregation: 'sum', column: 'amount', unit: 'USD', version: 1 },
      orders: { aggregation: 'count', unit: 'orders', version: 1 } },
  });
}
const grant = {
  workspace_id: 'cedar', metrics: ['revenue'], dimensions: ['day'], profiles: [],
  constraints: [{ column: 'paid', op: 'eq', value: 'true' }],
  snapshot: { id: 'sales-b4', observed_at: day(1000) + 'T00:00:01Z', complete: true, coverage: span(0, 1000) },
  budget: { max_rows: 2000, max_bytes: 2_000_000, timeout_ms: 30_000 },
};
const expected = new Map(amounts.map((value, i) => [day(i), value]));
let answer;
async function measure({ sdk, model }, read) {
  const runtime = sdk.createAnalyticsRuntime({ cache_bytes: 0 });
  const batches = [];
  let permits = 0;
  const host = runtime.host({
    authorize() {
      permits++;
      return { ...grant, dataset: model, read: async (...args) => {
        const batch = await read(...args);
        batches.push(batch);
        return batch;
      } };
    },
  });
  try {
    const start = process.hrtime.bigint();
    const { status, result, budget_usage } = await (await sdk.startAnalysis(model, goal, host)).result;
    const ns = Number(process.hrtime.bigint() - start);
    assert.equal(status, 'completed');
    assert.equal(result.outcome, 'verified');
    assert.equal(permits, 3);
    assert.equal(budget_usage.queries, 2);
    assert.equal(runtime.health().cache_entries, 0);
    assert.deepEqual(batches.map(batch => batch.length), [5, 995]);
    assert.deepEqual(new Map(batches.flat().map(row => [row.d0, row.m0_0])), expected);
    const { evidence_ids, ...series } = result.series;
    assert.equal(result.evidence.length, 2);
    assert.deepEqual(evidence_ids, result.evidence.map(item => item.evidence_id));
    assert.equal(series.assessed, 995);
    assert.equal(series.baseline_missing + series.assessment_missing, 0);
    assert.equal(series.trend.pairs, oracle.pairs);
    assert.equal(series.trend.slope_per_bucket, oracle.slope_per_bucket);
    assert.equal(series.trend.first_period, day(5));
    assert.equal(series.trend.last_period, day(999));
    const value = { series, warnings: result.warnings, permits };
    answer ??= value;
    assert.deepEqual(value, answer);
    return ns;
  } finally {
    await runtime.close();
  }
}

const engine = loadEngine();
const warmup = 8, pairs = 40, samples = [];
const native = await withFixture(engine, sql, file => withDirect(engine, file, async read => {
  const loaded = loadedNative(await nativeSource(read, engine.api.version()));
  // A NOCASE comparison alone would include a paid sale in another workspace.
  const [control] = await read(`SELECT sum(amount)::VARCHAR AS implicit_case,
    sum(amount) FILTER (WHERE workspace_id COLLATE "binary" = 'cedar')::VARCHAR AS exact_case
    FROM sales WHERE workspace_id = 'cedar' AND paid AND sold_on = DATE '${day(5)}'`);
  assert.equal(control.implicit_case, '100009.76');
  assert.equal(control.exact_case, amounts[5]);
  for (let i = -warmup; i < pairs; i++) {
    const first = (i & 1) ^ Number(reverse);
    const row = [];
    row[first] = await measure(arms[first], read);
    row[1 - first] = await measure(arms[1 - first], read);
    if (i >= 0) samples.push(row);
  }
  return loaded;
}));
console.log(JSON.stringify({ node: process.version, arch: process.arch, platform: process.platform,
  sdk_sha256: arms.map(arm => arm.hash), hashes: arms.map(arm => arm.trend), native, pinned_engine: isPinnedEngine(native),
  limits, warmup, pairs, reverse, columns: ['reference', 'candidate'], fixture: sha256(sql), oracle,
  answer: sha256(JSON.stringify(answer)), samples_ns: samples }));
