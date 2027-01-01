// Licensed under the Apache License, Version 2.0.

// Matched, warm DuckDB reads with no SDK cache. See docs/quality/ax-db-a-overhead.md.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { analyzeRuns } from '../index.mjs';
import { queryRuns } from '../src/run-query.mjs';
import { finalize } from '../src/runs.mjs';
import { limits, loadEngine, withDirect, withFixture, withOwner } from '../test/support/duckdb.mjs';
import { host, request, snapshot, table } from '../test/support/runs.mjs';

const { values } = parseArgs({ options: { full: { type: 'boolean' }, 'ax-bi': { type: 'boolean' } } });
const engine = loadEngine(values['ax-bi']);
const routes = { direct: withDirect };
if (values['ax-bi']) routes.owner = withOwner;
const repetitions = values.full ? 5 : 1;
const pairs = values.full ? 20 : 2;
const partitions = 4;
const plan = { ...request, rollup: true };
const access = { workspace: 'cedar', cutoff: snapshot.cutoff_revision, partitions };
const queries = Array.from({ length: partitions }, (_, part) => {
  const { sql, bindings } = queryRuns(plan, access, part);
  return { sql, bindings: Object.freeze(bindings) };
});
const digest = value => createHash('sha256').update(value).digest('hex');
const sourceDigest = paths => digest(paths.map(path => readFileSync(new URL(path, import.meta.url), 'utf8')).join('\0'));
const encode = rows => Buffer.from(JSON.stringify(rows), 'utf8');
const round = n => Number(n.toFixed(6));
const report = {
  workload: 'matched-run-overhead-v1', mode: values.full ? 'full' : 'smoke',
  started: new Date().toISOString(), verified: false, failures: 0,
  machine: { platform: process.platform, arch: process.arch, kernel: release(),
    cpu: cpus()[0].model, cpu_count: cpus().length, memory_bytes: totalmem() },
  versions: {
    node: process.version, ...engine.versions,
    sdk_sha256: sourceDigest(['contract', 'execution', 'runs', 'run-query', 'runtime'].map(n => `../src/${n}.mjs`)),
    harness_sha256: sourceDigest([
      './overhead.mjs', '../test/support/duckdb.mjs', '../test/support/runs.mjs', '../src/local.mjs',
    ]),
  },
  limits, concurrency: 1, cache: 'disabled', connection: 'warm', encoding: 'UTF-8 JSON rows',
  repetitions, warmup_pairs: 1, measured_pairs_per_repetition: pairs, run_partitions: partitions,
  plan, snapshot: { ...snapshot, cutoff_revision: String(snapshot.cutoff_revision) },
  query_sha256: digest(JSON.stringify(queries.map(({ sql, bindings }) =>
    [sql, bindings.map(b => [typeof b, String(b)])]))),
  results: [],
};
if (values['ax-bi']) {
  const owner = resolve(process.env.AX_BI_ROOT, 'ax-bi-services/dist/native/localDuckDbOwner.js');
  report.versions.owner_sha256 = digest(readFileSync(owner));
}

// The history shape adds a superseded state, a duplicate delivery and an
// invisible newer state. Each ten runs have eight A's and two B's.
// Two A's fail and all B's succeed. This yields exact terminating rates.
function fixture(deliveries, copies) {
  const runs = deliveries / copies;
  const input = copies === 1 ? 'i AS rid, 1 AS k' : 'i // 4 AS rid, i % 4 AS k';
  const seed = table + `INSERT INTO agent_runs
    SELECT 'cedar', rid::VARCHAR, CASE WHEN k = 0 THEN 1 WHEN k = 3 THEN 9 ELSE 2 END,
           'ops', IF(rid % 10 < 8, 'A', 'B'), '2026-11-02',
           CASE WHEN k = 3 THEN 'running' WHEN k = 0 OR rid % 5 = 0 THEN 'failed' ELSE 'succeeded' END
    FROM (SELECT ${input} FROM range(${deliveries}) AS t(i))`;
  const expected = encode([
    { model_id: 'A', grouping_id: '0', success_rate: '0.75000000', run_count: String(runs * 4 / 5) },
    { model_id: 'B', grouping_id: '0', success_rate: '1.00000000', run_count: String(runs / 5) },
    { model_id: null, grouping_id: '1', success_rate: '0.80000000', run_count: String(runs) },
  ]);
  return { seed, expected, runs };
}

// Trusted preapproved SQL. Merge the same partition counts and use the SDK's
// exact ordering, rounding and type conversions for the application payload.
async function baseline(read) {
  const groups = new Map();
  const signal = AbortSignal.timeout(plan.budget.timeout_ms);
  for (const { sql, bindings } of queries) {
    const raw = await read(sql, bindings, signal);
    for (const row of raw) {
      const record = { model_id: row.model_id, grouping_id: String(row.level_id) };
      const key = JSON.stringify(record);
      const prior = groups.get(key);
      if (prior) {
        prior.wins += row.wins;
        prior.runs += row.runs;
      } else groups.set(key, { record, level: Number(row.level_id), wins: row.wins, runs: row.runs });
    }
  }
  return { rows: finalize(plan, groups, partitions) };
}

async function checkEnvironment(read, { deliveries, copies }) {
  const settings = Object.keys(limits).map(k => `current_setting('${k}')::VARCHAR AS ${k}`);
  const [actual] = await read(`SELECT ${settings.join(', ')}, 9007199254740993::BIGINT AS probe`, []);
  assert.equal(actual.probe, 9007199254740993n);
  delete actual.probe;
  assert.deepEqual({ ...actual }, { ...limits, memory_limit: '128.0 MiB', max_temp_directory_size: '0 bytes' });
  report.observed_limits ??= actual;
  const [source] = await read(`SELECT count(*) AS deliveries,
    count(*) FILTER (WHERE run_id::BIGINT <> rowid // ${copies} OR
      revision <> CASE ${copies === 1 ? '1' : 'rowid % 4'} WHEN 0 THEN 1 WHEN 3 THEN 9 ELSE 2 END) AS out_of_order
    FROM main.agent_runs`, []);
  assert.equal(source.deliveries, BigInt(deliveries));
  assert.equal(source.out_of_order, 0n);
}

async function trial(read, series, result, repeat, expected) {
  await checkEnvironment(read, result);
  const samples = { repetition: repeat + 1, baseline_ms: [], sdk_ms: [] };
  series.trials.push(samples);
  let trace;
  async function measuredRead(sql, bindings, signal) {
    const raw = await read(sql, bindings, signal);
    trace.push({ sql, bindings, raw });
    return raw;
  }
  const grant = host(measuredRead, { run_partitions: partitions, snapshot });
  const runners = { baseline: () => baseline(measuredRead), sdk: () => analyzeRuns(plan, grant) };
  let reference;
  for (let pair = 0; pair <= pairs; pair++) {
    const order = (pair + repeat) % 2 ? ['sdk', 'baseline'] : ['baseline', 'sdk'];
    if (pair === 1) samples.first = order[0];
    for (const variant of order) {
      trace = [];
      const start = performance.now();
      const response = await runners[variant]();
      const bytes = encode(response.rows);
      const elapsed = performance.now() - start;
      // Compare every shot, including warm-up, after stopping its clock.
      assert.deepEqual(trace.map(({ sql, bindings }) => ({ sql, bindings })), queries);
      const raw = trace.map(item => item.raw);
      reference ??= raw;
      assert.deepEqual(raw, reference);
      assert.deepEqual(bytes, expected);
      if (variant === 'sdk') {
        assert.equal(response.cache, 'disabled');
        assert.equal(response.run_partitions, partitions);
        assert.equal(response.source.snapshot_id, snapshot.id);
        assert.equal(response.exact, true);
      }
      if (pair) samples[variant + '_ms'].push(round(elapsed));
    }
  }
  const [spill] = await read('SELECT coalesce(sum(size), 0)::BIGINT AS bytes FROM duckdb_temporary_files()', []);
  assert.equal(spill.bytes, 0n);
  samples.spill_after_bytes = Number(spill.bytes);
}

function summarize(series) {
  const baseline = series.trials.flatMap(t => t.baseline_ms);
  const sdk = series.trials.flatMap(t => t.sdk_ms);
  assert.equal(baseline.length, repetitions * pairs);
  assert.equal(sdk.length, baseline.length);
  series.measured_pairs = sdk.length;
  series.sdk_slower_pairs = sdk.filter((x, i) => x > baseline[i]).length;
  if (sdk.length < 100) return;
  function percentiles(input) {
    const sorted = input.toSorted((a, b) => a - b);
    const rank = fraction => sorted[Math.ceil(fraction * sorted.length) - 1];
    return { p50: rank(0.50), p95: rank(0.95) };
  }
  series.baseline_ms = percentiles(baseline);
  series.sdk_ms = percentiles(sdk);
  series.p95_overhead_ms = round(series.sdk_ms.p95 - series.baseline_ms.p95);
  series.p95_ratio = round(series.sdk_ms.p95 / series.baseline_ms.p95);
  series.within_target = series.baseline_ms.p95 >= 100 ? series.sdk_ms.p95 <= 1.15 * series.baseline_ms.p95 : null;
}

try {
  for (const [deliveries, copies] of [[100_000, 1], [100_000, 4], [1_000_000, 1], [1_000_000, 4]]) {
    const { seed, expected, runs } = fixture(deliveries, copies);
    const result = { deliveries, copies, runs, seed_sha256: digest(seed), result_sha256: digest(expected),
      result_bytes: expected.length, series: {} };
    report.results.push(result);
    for (let repeat = 0; repeat < repetitions; repeat++) {
      await withFixture(engine, seed, async file => {
        const order = Object.entries(routes);
        if (repeat % 2) order.reverse();
        for (const [name, open] of order) {
          const series = result.series[name] ??= { trials: [] };
          await open(engine, file, read => trial(read, series, result, repeat, expected));
        }
      });
      process.stderr.write(`${deliveries} deliveries, ${runs} runs, repetition ${repeat + 1}/${repetitions} verified\n`);
    }
    for (const series of Object.values(result.series)) summarize(series);
  }
  report.verified = true;
} catch (error) {
  report.failures++;
  throw error;
} finally {
  report.finished = new Date().toISOString();
  report.process_peak_rss_kib = process.resourceUsage().maxRSS;
  console.log(JSON.stringify(report));
}
