// Licensed under the Apache License, Version 2.0.

// Run after npm ci with the DuckDB peer installed. The fixture is in memory.
import assert from 'node:assert/strict';
import { DuckDBInstance } from '@duckdb/node-api';
import { registerDataset, startAnalysis } from 'akidb-a';

const required = type => ({ type, nullable: false });
const model = registerDataset({
  dataset: 'sales', version: 1, grain: ['workspace_id', 'id'], time_field: 'sold_on',
  columns: { workspace_id: required('VARCHAR'), id: required('BIGINT'), sold_on: required('DATE'),
    region: { type: 'VARCHAR', nullable: true } },
  dimensions: { day: { column: 'sold_on', bucket: 'day', version: 1 }, region: { column: 'region', version: 1 } },
  metrics: { orders: { aggregation: 'count', unit: 'orders', version: 1 } },
});
const request = {
  goal: 'profile_quality', dataset: model.dataset, metric: 'orders', time_dimension: 'day',
  allowed_dimensions: ['region'],
  baseline_period: { start: '2026-01-01', end_exclusive: '2026-01-04' },
  period: { start: '2026-01-04', end_exclusive: '2026-01-07' },
};

const database = await DuckDBInstance.create(':memory:', { threads: '1', enable_external_access: 'false' });
try {
  const connection = await database.connect();
  try {
    (await connection.run(`
      CREATE TABLE sales(workspace_id VARCHAR, id BIGINT, sold_on DATE, region VARCHAR);
      INSERT INTO sales VALUES ('cedar', 1, '2026-01-01', 'North'), ('cedar', 2, '2026-01-01', 'North'),
        ('cedar', 3, '2026-01-03', NULL), ('cedar', 4, '2026-01-04', 'North'), ('cedar', 5, '2026-01-06', 'South');
    `)).closeSync();

    const host = {
      authorize: () => ({
        dataset: model, workspace_id: 'cedar', metrics: ['orders'], dimensions: ['day', 'region'], profiles: ['region'],
        snapshot: { id: 'sales-january', observed_at: '2026-01-07T00:00:01Z', complete: true,
          coverage: { start: request.baseline_period.start, end_exclusive: request.period.end_exclusive } },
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
    const { quality } = session.result;
    assert.deepEqual(quality.baseline, { buckets: 3, missing_buckets: 1, row_count: '3' });
    assert.deepEqual(quality.assessment, { buckets: 3, missing_buckets: 1, row_count: '2' });
    const [region] = quality.dimensions;
    assert.equal(region.baseline.missing, '1');
    assert.deepEqual(region.distribution_shift, { method: 'total_variation', numerator: '1', denominator: '2' });
    console.log(JSON.stringify(session, null, 2));
  } finally {
    connection.closeSync();
  }
} finally {
  database.closeSync();
}
