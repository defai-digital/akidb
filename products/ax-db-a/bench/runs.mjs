// Licensed under the Apache License, Version 2.0.

// Correctness under a memory cap. This is not a latency benchmark.
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { analyzeRuns } from '../index.mjs';
import { limits, loadEngine, withDirect, withFixture, withOwner } from '../test/support/duckdb.mjs';
import { host, request, snapshot, table } from '../test/support/runs.mjs';

const { values } = parseArgs({
  options: { full: { type: 'boolean' }, 'ax-bi': { type: 'boolean' } },
});
const engine = loadEngine(values['ax-bi']);
const deliveries = values.full ? 10_000_000 : 100_000;
const partitions = values.full ? 16 : 4;
const routes = { direct: withDirect };
if (values['ax-bi']) routes.owner = withOwner;
const plan = { ...request, rollup: true };

for (const copies of [1, 4]) {
  const runs = deliveries / copies;
  // Four deliveries per run exercise retries, replay and a newer state
  // beyond the permitted cutoff. Each run's visible final outcome is fixed.
  const seed = table + `INSERT INTO agent_runs
    SELECT 'cedar', i::VARCHAR, CASE WHEN k = 3 THEN 9 WHEN k = 0 THEN 1 ELSE 2 END,
           'agent', IF(i % 2 = 0, 'A', 'B'), '2026-11-02',
           CASE WHEN k = 0 THEN 'failed' WHEN k = 3 THEN 'running'
                WHEN i % 3 = 0 THEN 'failed' ELSE 'succeeded' END
    FROM range(${runs}) AS r(i) CROSS JOIN range(${copies === 1 ? '1, 2' : '4'}) AS t(k)`;
  const expected = [];
  for (const model of ['A', 'B', null]) {
    const first = model === 'B' ? 1 : 0;
    const step = model === null ? 1 : 2;
    let n = 0;
    let wins = 0;
    for (let i = first; i < runs; i += step) {
      n++;
      if (i % 3) wins++;
    }
    // At these fixed scales the ratios terminate within eight decimal places.
    assert.equal((wins * 100_000_000) % n, 0);
    expected.push({ model_id: model, grouping_id: model === null ? '1' : '0',
      success_rate: (wins / n).toFixed(8), run_count: String(n) });
  }

  await withFixture(engine, seed, async file => {
    for (const [route, open] of Object.entries(routes)) {
      await open(engine, file, async read => {
        const result = await analyzeRuns(plan, host(read, { run_partitions: partitions, snapshot }));
        assert.deepEqual(result.rows, expected);
        assert.equal(result.run_partitions, partitions);
        console.log(JSON.stringify({ route, deliveries, runs, partitions, limits,
          versions: engine.versions, total: result.rows.at(-1), verified: true }));
      });
    }
  });
}
