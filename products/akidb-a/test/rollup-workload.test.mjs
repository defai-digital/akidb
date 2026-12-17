// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { runRollupWorkload } from '../bench/rollup-workload.mjs';

test('measure a fresh rollup and a real changed-snapshot replacement against exact facts', async () => {
  const result = await runRollupWorkload({ rows: 4000, samples: 3 });
  assert.equal(result.verified, true);
  assert.deepEqual(result.fixture, { id: 'sales-skew-exact-v1', sha256: result.fixture.sha256, initial_fact_rows: 4000,
    appended_fact_rows: 400, final_fact_rows: 4400 });
  assert.match(result.fixture.sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(result.guards, { stale_snapshot: 'STALE', mismatched_rollup_version: 'STALE',
    ineligible_distinct_count: 'NO_MATCH', results_verified_against_facts_oracle: true });

  const [{ initial, maintenance, append_ms, append_checkpoint_ms, checks_reused }] = result.builds;
  assert.notEqual(initial.receipt.id, maintenance.receipt.id);
  assert.notEqual(initial.name, maintenance.name);
  assert.ok(maintenance.rollup_rows > initial.rollup_rows);
  assert.ok(append_ms >= 0 && append_checkpoint_ms >= 0 && checks_reused > 0);
  for (const phase of [initial, maintenance]) {
    assert.equal(phase.before.wal_bytes, 0);
    assert.equal(phase.after.wal_bytes, 0);
    assert.equal(phase.file_growth_bytes, phase.after.file_bytes - phase.before.file_bytes);
    assert.ok(phase.referenced_data_block_bytes > 0);
    assert.equal(phase.total_ms, phase.transaction_ms + phase.checkpoint_ms);
  }

  const { workload, candidates, budget } = result.advisory_input;
  assert.deepEqual(workload.map(entry => [entry.id, entry.executions]), [['by_region_month', 60], ['sparse_region_day', 12]]);
  for (const [index, plan] of result.plans.entries()) {
    assert.match(plan.expected_sha256, /^[a-f0-9]{64}$/);
    assert.equal(plan.raw_rows, 4400);
    assert.equal(plan.rollup_rows, maintenance.rollup_rows);
    for (const arm of [plan.raw_ms, plan.rollup_ms]) {
      assert.equal(arm.samples_ms.length, 3);
      const measured = arm.samples_ms.toSorted((a, b) => a - b);
      assert.equal(arm.p50, measured[1]);
      assert.equal(arm.p95, measured[2]);
    }
    assert.deepEqual(workload[index].request, plan.request);
    assert.equal(workload[index].raw_us, Math.round(plan.raw_ms.p50 * 1000));
    assert.equal(workload[index].rollup_us.daily, Math.round(plan.rollup_ms.p50 * 1000));
  }
  assert.deepEqual(candidates, [{ rollup: 'daily', build_us: Math.round(initial.total_ms * 1000),
    maintenance_us: Math.round(maintenance.total_ms * 1000),
    storage_bytes: initial.file_growth_bytes > 0 ? initial.file_growth_bytes : initial.referenced_data_block_bytes }]);
  assert.deepEqual(budget, { max_bytes: 67_108_864, max_build_us: 5_000_000 });
  const raw = workload.reduce((total, item) => total + item.raw_us * item.executions, 0);
  const fastest = workload.reduce((total, item) =>
    total + Math.min(item.raw_us, item.rollup_us.daily) * item.executions, 0);
  const cost = candidates[0];
  const usable = cost.storage_bytes <= budget.max_bytes && cost.build_us <= budget.max_build_us;
  const built = fastest + cost.build_us + cost.maintenance_us;
  assert.deepEqual(result.advice.selected, usable && built < raw ? ['daily'] : []);
  assert.equal(result.advice.raw_us, raw);
  assert.equal(result.advice.total_us, usable ? Math.min(raw, built) : raw);
});

test('reject invalid fixture scales before requesting DuckDB', async () => {
  await assert.rejects(runRollupWorkload({ rows: 999 }), /rows must be/);
  await assert.rejects(runRollupWorkload({ samples: 1.5 }), /samples must be/);
  await assert.rejects(runRollupWorkload({ repetitions: 0 }), /repetitions must be/);
});
