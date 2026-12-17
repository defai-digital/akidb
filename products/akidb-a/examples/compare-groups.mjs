// Licensed under the Apache License, Version 2.0.

// Run after npm ci with the DuckDB peer installed. The fixture is in memory.
import assert from 'node:assert/strict';
import { DuckDBInstance } from '@duckdb/node-api';
import { registerDataset, startAnalysis } from 'akidb-a';

const required = type => ({ type, nullable: false });
const model = registerDataset({
  dataset: 'sales', version: 1, grain: ['workspace_id', 'id'], time_field: 'sold_on',
  columns: { workspace_id: required('VARCHAR'), id: required('BIGINT'), sold_on: required('DATE'),
    cohort: required('VARCHAR'), participant: required('VARCHAR') },
  dimensions: { cohort: { column: 'cohort', version: 1 }, participant: { column: 'participant', version: 1 } },
  metrics: { orders: { aggregation: 'count', unit: 'orders', version: 1 } },
});
const period = { start: '2026-01-01', end_exclusive: '2026-02-01' };
// Plan a fixed family and independent units before comparing the two cohorts.
const family = { metric: 'orders', group_dimension: 'cohort', unit_dimension: 'participant', groups: ['control', 'pilot'] };
const request = { goal: 'compare_groups', dataset: model.dataset, ...family, period, budget: { max_queries: 1 } };

const database = await DuckDBInstance.create(':memory:', { threads: '1', enable_external_access: 'false' });
try {
  const connection = await database.connect();
  try {
    (await connection.run(`
      CREATE TABLE sales(workspace_id VARCHAR, id BIGINT, sold_on DATE, cohort VARCHAR, participant VARCHAR);
      INSERT INTO sales
      SELECT 'cedar', row_number() OVER (), DATE '2026-01-15', c.cohort, c.participant
      FROM (VALUES ('control', 'private-control-1', 1), ('control', 'private-control-2', 2),
        ('control', 'private-control-3', 3), ('control', 'private-control-4', 4), ('control', 'private-control-5', 5),
        ('pilot', 'private-pilot-1', 3), ('pilot', 'private-pilot-2', 4), ('pilot', 'private-pilot-3', 5),
        ('pilot', 'private-pilot-4', 6), ('pilot', 'private-pilot-5', 7)) AS c(cohort, participant, units)
      CROSS JOIN LATERAL range(c.units);
    `)).closeSync();

    const host = {
      comparison_design: { design: 'independent', version: 1, minimum_units: 5, ...family },
      authorize: () => ({
        dataset: model, workspace_id: 'cedar', metrics: ['orders'], dimensions: ['cohort', 'participant'], profiles: [],
        snapshot: { id: 'trial-1', observed_at: '2026-02-01T00:00:01Z', complete: true,
          coverage: period },
        budget: { max_rows: 100, max_bytes: 65_536, timeout_ms: 10_000 },
        async read(sql, bindings, signal) {
          signal.throwIfAborted();
          const interrupt = () => connection.interrupt();
          signal.addEventListener('abort', interrupt, { once: true });
          try {
            const rows = await connection.run(sql, bindings);
            try { return await rows.getRowObjects(); } finally { rows.closeSync(); }
          } finally {
            signal.removeEventListener('abort', interrupt);
          }
        },
      }),
    };
    const handle = await startAnalysis(model, request, host);
    const session = await handle.result;
    assert.equal(session.status, 'completed');
    const { comparison } = session.result;
    const { contrasts } = comparison;
    assert.equal(comparison.method, 'welch_t');
    assert.equal(comparison.causal_claim, false);
    assert.deepEqual(comparison.groups.map(group => group.mean), [3, 5]);
    assert.equal(contrasts[0].difference, -2);
    assert.equal(contrasts[0].confidence_interval.length, 2);
    assert.equal(contrasts[0].significant, false);
    assert.equal(session.budget_usage.queries, 1);
    const serialized = JSON.stringify(session, null, 2);
    assert.equal(/private-(?:control|pilot)-[1-5]/.test(serialized), false);
    console.log(serialized);
  } finally {
    connection.closeSync();
  }
} finally {
  database.closeSync();
}
