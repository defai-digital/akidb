// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { bindings, canonicalCounts, combined, countFixture, expectedCounts, runSeparate, separate } from '../test/support/counts.mjs';
import { limits, loadEngine, withDirect, withFixture, withOwner } from '../test/support/duckdb.mjs';

const { values: options } = parseArgs({
  options: { full: { type: 'boolean' }, 'ax-bi': { type: 'boolean' } },
});
const engine = loadEngine(options['ax-bi']);
const sizes = options.full ? [100_000, 1_000_000, 10_000_000] : [100_000];
const repetitions = options.full ? 6 : 1;
const pairs = options.full ? 20 : 2;
const digest = value => createHash('sha256').update(value).digest('hex');
const report = {
  workload: 'model-outcome-counts-v1', started: new Date().toISOString(),
  machine: { platform: process.platform, arch: process.arch, kernel: release(),
    cpu: cpus()[0].model, memory_bytes: totalmem() },
  versions: { node: process.version, ...engine.versions },
  limits, concurrency: 1, repetitions, warmup_pairs: 1, measured_pairs_per_repetition: pairs,
  sql_sha256: digest(JSON.stringify([separate, combined, bindings.map(String)])),
  results: [],
};
if (options['ax-bi']) {
  const owner = resolve(process.env.AX_BI_ROOT, 'ax-bi-services/dist/native/localDuckDbOwner.js');
  report.versions.owner_sha256 = digest(readFileSync(owner));
}

const routes = { direct: withDirect };
if (options['ax-bi']) routes.owner = withOwner;

async function measure(size) {
  const seed = countFixture(size);
  const result = { size, seed_sha256: digest(seed), series: {} };
  report.results.push(result);
  const reference = expectedCounts(size);
  for (let repeat = 0; repeat < repetitions; repeat++) {
    await withFixture(engine, seed, async file => {
      const order = Object.entries(routes);
      if (repeat % 2) order.reverse();
      for (const [name, open] of order) {
        await open(engine, file, async read => {
          const settings = Object.keys(limits).map(key => `current_setting('${key}')::VARCHAR AS ${key}`);
          const [actual] = await read(`SELECT ${settings.join(', ')}, 9007199254740993::BIGINT AS probe`, []);
          assert.equal(actual.probe, 9007199254740993n);
          delete actual.probe;
          report.observed_limits ??= actual;
          assert.deepEqual(actual, report.observed_limits, 'Execution limits changed between measurements');
          const series = result.series[name] ??= { separate_ms: [], combined_ms: [] };
          const queries = [
            ['separate_ms', () => runSeparate(read)],
            ['combined_ms', () => read(combined, bindings)],
          ];
          if (repeat % 2) queries.reverse();
          for (let pair = 0; pair <= pairs; pair++) {
            // Alternate which plan runs first. Pair zero warms both paths.
            if (pair > 0) queries.reverse();
            for (const [key, query] of queries) {
              const start = performance.now();
              const rows = await query();
              const elapsed = performance.now() - start;
              const normalized = canonicalCounts(rows, size);
              assert.deepEqual(normalized, reference, `${size} rows, ${name} ${key}, repeat ${repeat}, pair ${pair}`);
              if (pair > 0) series[key].push(Number(elapsed.toFixed(3)));
            }
          }
        });
      }
    });
    process.stderr.write(`${size} rows, repetition ${repeat + 1}/${repetitions} verified\n`);
  }
  result.result_rows = reference.length;
  result.result_sha256 = digest(reference.join('\n'));
  for (const series of Object.values(result.series)) {
    for (const [key, samples] of Object.entries(series)) {
      const sorted = samples.toSorted((a, b) => a - b);
      const nearestRank = p => sorted[Math.ceil(sorted.length * p) - 1];
      series[key] = { samples };
      if (sorted.length >= 20) series[key].p50 = nearestRank(0.5);
      if (sorted.length >= 100) series[key].p95 = nearestRank(0.95);
    }
  }
}

try {
  for (const size of sizes) await measure(size);
  report.verified = true;
} finally {
  report.finished = new Date().toISOString();
  report.process_peak_rss_kib = process.resourceUsage().maxRSS;
  console.log(JSON.stringify(report, null, 2));
}
