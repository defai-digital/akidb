// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { analyze, analyzeRuns, createAnalyticsRuntime, profileDataset, registerDataset } from 'akidb-a';
import { loadEngine, withDirect, withFixture, withOwner } from './support/duckdb.mjs';
import { host, request, seed } from './support/runs.mjs';

const total = { ...request, group_by: [] };
const reuse = {
  principal_id: 'reader', policy_version: 'rules-1', source_version: 'agent-runs-1', data_revision: '1',
};
const workspaces = [
  ['cedar', '10', '0.20000000'], ['CEDAR', '1', '0.00000000'],
  ['empty', '0', null], ['nulls', '3', '0.33333333'],
];
const routes = [['DuckDB', loadEngine(), withDirect, 1]];
if (process.env.AX_BI_ROOT) routes.push(['AX BI chart-v1', loadEngine(true), withOwner, 3]);

const orders = `CREATE TABLE orders(workspace_id VARCHAR, order_id BIGINT, region VARCHAR, units BIGINT);
INSERT INTO orders VALUES ('cedar', 1, 'west', 5), ('cedar', 2, 'east', 8), ('CEDAR', 1, 'west', 9);`;
const text = { type: 'VARCHAR', nullable: false };
const integer = { type: 'BIGINT', nullable: false };
const model = version => registerDataset({
  dataset: 'orders', version: 1, grain: ['workspace_id', 'order_id'],
  columns: { workspace_id: text, order_id: integer, region: text, units: integer },
  metrics: { quantity: { column: 'units', aggregation: 'sum', unit: 'items', version } },
  dimensions: { region: { column: 'region', version: 1 } },
});

for (const [name, engine, connect, limit] of routes) {
  test(name + ' isolates registered model versions, filters, profile grants and row constraints', async () => {
    await withFixture(engine, orders, file => connect(engine, file, async read => {
      const runtime = createAnalyticsRuntime({ cache_bytes: 65536 });
      const plan = { dataset: 'orders', version: 1, mode: 'exact', budget: request.budget };
      const chart = { ...plan, group_by: [], metrics: ['quantity'] };
      const profile = { ...plan, field: 'region' };
      const grant = (dataset, region, profiles = ['region']) => runtime.host(host(read, {
        dataset, reuse, profiles, metrics: ['quantity'], dimensions: ['region'],
        constraints: [{ column: 'region', op: 'eq', value: region }],
      }));
      for (const version of [1, 2]) {
        const dataset = model(version);
        const west = grant(dataset, 'west');
        const cold = await analyze(dataset, chart, west);
        assert.equal(cold.cache, 'miss');
        assert.equal(cold.schema[0].version, version);
        assert.deepEqual(cold.rows, [{ quantity: '5' }]);
        assert.equal((await analyze(dataset, chart, west)).cache, 'hit');
        const east = await analyze(dataset, chart, grant(dataset, 'east'));
        assert.equal(east.cache, 'miss');
        assert.deepEqual(east.rows, [{ quantity: '8' }]);
        for (const [value, quantity] of [['west', '5'], ['east', null]]) {
          const filters = [{ dimension: 'region', op: 'eq', value }];
          const filtered = await analyze(dataset, { ...chart, filters }, west);
          assert.equal(filtered.cache, 'miss');
          assert.deepEqual(filtered.rows, [{ quantity }]);
          assert.deepEqual(filtered.plan.filters, [{ dimension: 'region', op: 'eq' }]);
        }
        assert.equal((await profileDataset(dataset, profile, west)).cache, 'miss');
        const cached = await profileDataset(dataset, profile, west);
        assert.equal(cached.cache, 'hit');
        assert.equal(cached.profile.row_count, '1');
      }
      const dataset = model(2);
      await assert.rejects(profileDataset(dataset, profile, grant(dataset, 'west', [])), { code: 'ACCESS_DENIED' });
      assert.equal(runtime.health().cache_entries, 0);
      await runtime.close();
    }));
  });

  test(name + ' admits a burst of 16 callers and restarts with an empty cache', async () => {
    await withFixture(engine, seed, file => connect(engine, file, async read => {
      const config = { cache_bytes: 65536, max_concurrent: limit, max_queued: 16 - limit };
      const runtime = createAnalyticsRuntime(config);
      let grants = 0;
      let reads = 0;
      let active = 0;
      let peak = 0;
      const guarded = async (...args) => {
        reads++;
        peak = Math.max(peak, ++active);
        try { return await read(...args); } finally { active--; }
      };
      const results = await Promise.all(Array.from({ length: 16 }, async (_, i) => {
        const [workspace_id, run_count, success_rate] = workspaces[i % workspaces.length];
        const result = await analyzeRuns(total, runtime.host({
          authorize() {
            grants++;
            return host(guarded, { workspace_id, reuse }).authorize();
          },
        }));
        assert.deepEqual(result.rows, [{ run_count, success_rate }]);
        return result;
      }));
      assert.equal(grants, 16);
      assert.equal(peak, limit);
      assert.equal(runtime.health().peak_queued, 16 - limit);
      assert.equal(runtime.health().cache_entries, workspaces.length);
      assert.equal(runtime.health().completed, 16);
      assert.ok(reads >= workspaces.length && reads < 16);
      assert.equal(reads + runtime.health().hits, 16);
      await runtime.close();
      assert.equal(runtime.health().cache_entries, 0);
      const next = createAnalyticsRuntime(config);
      const recomputed = await analyzeRuns(total, next.host(host(read, { reuse })));
      assert.equal(recomputed.cache, 'miss');
      assert.deepEqual(recomputed.rows, results[0].rows);
      await next.close();
    }));
  });

  test(name + ' recomputes corrections and deletions at the same cutoff', async () => {
    const runtime = createAnalyticsRuntime({ cache_bytes: 65536 });
    const correction = `INSERT INTO agent_runs VALUES
      ('cedar','1',3,'ops','A','2026-11-01','failed');`;
    const deletion = `DELETE FROM agent_runs WHERE encode(workspace_id)=encode('cedar') AND run_id='2';`;
    for (const [data_revision, change, count, rate] of [
      ['1', '', '10', '0.20000000'],
      ['2', correction, '10', '0.10000000'],
      ['3', correction + deletion, '9', '0.00000000'],
    ]) {
      await withFixture(engine, seed + change, file => connect(engine, file, async read => {
        const managed = runtime.host(host(read, { reuse: { ...reuse, data_revision } }));
        const cold = await analyzeRuns(total, managed);
        assert.equal(cold.cache, 'miss');
        const warm = await analyzeRuns(total, managed);
        assert.equal(warm.cache, 'hit');
        assert.deepEqual(warm.rows, [{ run_count: count, success_rate: rate }]);
        assert.deepEqual(warm.rows, (await analyzeRuns(total, host(read))).rows);
        assert.equal(runtime.health().cache_entries, 1);
      }));
    }
    await runtime.close();
  });
}
