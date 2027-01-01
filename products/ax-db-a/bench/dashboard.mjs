// Licensed under the Apache License, Version 2.0.
// Ten compatible count charts over one scoped table. Separate charts run
// serially. Combined charts use one compileCountRollup query and demultiplex
// into ten chart arrays. Assertions run outside timers.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { compileCountRollup } from '../index.mjs';
import { limits, loadEngine, withDirect, withFixture, withOwner } from '../test/support/duckdb.mjs';

const { values: options } = parseArgs({
  options: { full: { type: 'boolean' }, 'ax-bi': { type: 'boolean' }, smoke: { type: 'boolean' } },
});
const engine = loadEngine(options['ax-bi']);
const size = options.full ? 1_000_000 : 100_000;
const repetitions = options.smoke ? 1 : 5, measuredPairs = options.smoke ? 2 : 20;
const digest = value => createHash('sha256').update(value).digest('hex');
const dimensions = ['region', 'channel', 'plan', 'tier'];
const groupingSets = [['region'], ['channel'], ['plan'], ['tier'], ['region', 'channel'],
  ['region', 'plan'], ['region', 'tier'], ['channel', 'plan'], ['channel', 'tier'], ['plan', 'tier']];
const bindings = ['cedar'];
const sourceSql = 'SELECT region, channel, plan, tier FROM dashboard_events WHERE workspace_id = ?';
const maskOf = set => dimensions.reduce(
  (mask, name, index) => set.includes(name) ? mask : mask | (1 << (dimensions.length - 1 - index)), 0);
const table = `CREATE TABLE dashboard_events AS SELECT
  CASE WHEN i % 10 = 9 THEN 'other' ELSE 'cedar' END AS workspace_id,
  CASE WHEN i % 37 = 0 THEN NULL WHEN i % 5 < 3 THEN 'west' WHEN i % 5 = 3 THEN 'east' ELSE 'north' END AS region,
  CASE WHEN i % 41 = 0 THEN NULL WHEN i % 7 < 4 THEN 'web' WHEN i % 7 = 4 THEN 'store' ELSE 'partner' END AS channel,
  CASE WHEN i % 43 = 0 THEN NULL WHEN i % 11 < 6 THEN 'free' WHEN i % 11 < 9 THEN 'team' ELSE 'enterprise' END AS plan,
  CASE WHEN i % 47 = 0 THEN NULL WHEN i % 3 = 0 THEN 'smb' ELSE 'mid' END AS tier
  FROM range(${size}) AS r(i)`;

const charts = groupingSets.map(set => {
  const list = set.map(name => '"' + name + '"').join(', ');
  return { id: set.join('_'), dimensions: set, grouping_id: maskOf(set),
    sql: `SELECT ${list}, count(*) AS row_count FROM (${sourceSql}) GROUP BY ${list}` };
});
const byMask = new Map(charts.map(chart => [String(chart.grouping_id), chart]));
const combinedSql = compileCountRollup({ sourceSql, dimensions, groupingSets });

const rowDims = i => ({
  region: i % 37 === 0 ? null : i % 5 < 3 ? 'west' : i % 5 === 3 ? 'east' : 'north',
  channel: i % 41 === 0 ? null : i % 7 < 4 ? 'web' : i % 7 === 4 ? 'store' : 'partner',
  plan: i % 43 === 0 ? null : i % 11 < 6 ? 'free' : i % 11 < 9 ? 'team' : 'enterprise',
  tier: i % 47 === 0 ? null : i % 3 === 0 ? 'smb' : 'mid',
});

// Independent expected counts over rows in the scoped workspace. It never
// calls SQL grouping or grouping_id. Actual NULL values stay null keys.
function referenceFor(rows) {
  const maps = Object.fromEntries(charts.map(chart => [chart.id, new Map()]));
  let scoped = 0;
  for (let i = 0; i < rows; i++) {
    if (i % 10 === 9) continue;
    scoped++;
    const row = rowDims(i);
    for (const chart of charts) {
      const key = JSON.stringify(chart.dimensions.map(name => row[name]));
      maps[chart.id].set(key, (maps[chart.id].get(key) ?? 0) + 1);
    }
  }
  const expected = Object.fromEntries(charts.map(chart => [chart.id,
    [...maps[chart.id]].map(([key, n]) => JSON.stringify([...JSON.parse(key), String(n)])).sort()]));
  return { scoped, excluded: rows - scoped, charts: expected };
}

const canonical = (chart, rows) => rows.map(row => JSON.stringify([
  ...chart.dimensions.map(name => row[name] ?? null), String(row.row_count)])).sort();
async function runSeparate(read) {
  const out = {};
  for (const chart of charts) out[chart.id] = await read(chart.sql, bindings);
  return out;
}

async function runCombined(read) {
  const raw = await read(combinedSql, bindings);
  const out = Object.fromEntries(charts.map(chart => [chart.id, []]));
  for (const row of raw) {
    const chart = byMask.get(String(row.grouping_id));
    if (chart) out[chart.id].push(Object.fromEntries([['row_count', row.row_count],
      ...chart.dimensions.map(name => [name, row[name]])]));
  }
  return { raw, charts: out };
}

function verify(output, reference, label, combined = false) {
  const actual = combined ? output.charts : output;
  for (const chart of charts) assert.deepEqual(canonical(chart, actual[chart.id] ?? []),
    reference.charts[chart.id], `${label} chart ${chart.id}`);
  if (!combined) return;
  assert.equal(Object.values(actual).reduce((n, rows) => n + rows.length, 0), output.raw.length,
    `${label} demultiplexed row count`);
  const single = charts[0], pair = charts[4]; // region, then region plus channel
  const total = output.raw.find(row => String(row.grouping_id) === String(single.grouping_id) &&
    row.region !== null && row.channel === null);
  const actualNull = total && output.raw.find(row => String(row.grouping_id) ===
    String(pair.grouping_id) && row.region === total.region && row.channel === null);
  assert.ok(total && actualNull, `${label} actual NULL and total rows must stay distinct`);
}

const summarize = samples => {
  const sorted = samples.toSorted((a, b) => a - b);
  const nearest = p => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)];
  return { n: sorted.length, p50: nearest(0.5), p95: nearest(0.95), p99: nearest(0.99), samples };
};

const startedMs = performance.now();
const report = {
  workload: 'dashboard-ten-charts-v1', started: new Date().toISOString(),
  versions: { node: process.version, ...engine.versions }, limits,
  concurrency: 1, result_cache: false, thresholds_applied: false,
  repetitions, warmup_pairs: 1, measured_pairs_per_repetition: measuredPairs, size,
  charts: charts.map(({ id, dimensions, grouping_id }) => ({ id, dimensions, grouping_id })),
  incompatible_case_boundaries: [
    'Different bindings, workspace scopes, sources or filters cannot share one compiled query.',
    'Non-count metrics, per-chart aggregates, duplicate sets and uncovered dimensions are outside scope.',
    'This benchmark covers only ten compatible count charts over one source and one binding.',
  ],
  regressions: [], verified: false, results: [],
};
if (options['ax-bi']) report.versions.owner_sha256 = digest(
  readFileSync(resolve(process.env.AX_BI_ROOT, 'ax-bi-services/dist/native/localDuckDbOwner.js')));

const routes = options['ax-bi'] ? { direct: withDirect, owner: withOwner } : { direct: withDirect };
async function measure() {
  const reference = referenceFor(size);
  assert.ok(reference.excluded > 0, 'fixture must include rows from another workspace');
  assert.ok(reference.charts.region.some(line => JSON.parse(line)[0] === null),
    'fixture must include actual NULL dimension rows');
  const result = { size, seed_sha256: digest(table), reference_rows: reference.scoped,
    excluded_workspace_rows: reference.excluded, series: {} };
  report.results.push(result);
  for (let repeat = 0; repeat < repetitions; repeat++) {
    await withFixture(engine, table, async file => {
      const routeOrder = Object.entries(routes);
      if (repeat % 2) routeOrder.reverse();
      for (const [route, open] of routeOrder) await open(engine, file, async read => {
        const series = result.series[route] ??= { separate_ms: [], combined_ms: [] };
        const queries = [['separate_ms', () => runSeparate(read)],
          ['combined_ms', () => runCombined(read)]];
        if (repeat % 2) queries.reverse();
        for (let pair = 0; pair <= measuredPairs; pair++) {
          if (pair > 0) queries.reverse();
          for (const [key, query] of queries) {
            const start = performance.now();
            const output = await query();
            const elapsed = performance.now() - start;
            verify(output, reference,
              `${size} rows ${route} repeat ${repeat} pair ${pair} ${key}`, key === 'combined_ms');
            if (pair > 0) series[key].push(Number(elapsed.toFixed(3)));
          }
        }
      });
    });
    process.stderr.write(`${size} rows, repetition ${repeat + 1}/${repetitions} verified\n`);
  }
  for (const [route, series] of Object.entries(result.series)) {
    series.separate_ms = summarize(series.separate_ms);
    series.combined_ms = summarize(series.combined_ms);
    for (const metric of ['p50', 'p95', 'p99']) {
      const separate = series.separate_ms[metric], combined = series.combined_ms[metric];
      if (combined > separate) report.regressions.push({ size, route, metric,
        separate_ms: separate, combined_ms: combined,
        delta_ms: Number((combined - separate).toFixed(3)) });
    }
  }
}

try {
  await measure();
  report.verified = true;
} finally {
  report.finished = new Date().toISOString();
  report.elapsed_ms = Number((performance.now() - startedMs).toFixed(3));
  report.process_peak_rss_kib = process.resourceUsage().maxRSS;
  console.log(JSON.stringify(report, null, 2));
}
