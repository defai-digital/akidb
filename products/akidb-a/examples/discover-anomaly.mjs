// Licensed under the Apache License, Version 2.0.

// Run after npm ci. The fixture lives only in this process.
import assert from 'node:assert/strict';
import { DuckDBInstance } from '@duckdb/node-api';
import { registerDataset, startAnalysis } from 'akidb-a';

const required = type => ({ type, nullable: false });
const model = registerDataset({
  dataset: 'daily_sales', version: 1, grain: ['workspace_id', 'id'], time_field: 'sold_on',
  columns: { workspace_id: required('VARCHAR'), id: required('BIGINT'), sold_on: required('DATE'),
    amount: required('DECIMAL(12,2)') },
  dimensions: { day: { column: 'sold_on', version: 1, bucket: 'day' } },
  metrics: { revenue: { aggregation: 'sum', column: 'amount', unit: 'USD', version: 1 } },
});
const request = {
  goal: 'discover_anomaly', dataset: model.dataset, metric: 'revenue', time_dimension: 'day',
  baseline_period: { start: '2026-01-01', end_exclusive: '2026-01-08' },
  period: { start: '2026-01-08', end_exclusive: '2026-01-17' },
};

const database = await DuckDBInstance.create(':memory:', { threads: '1', enable_external_access: 'false' });
try {
  const connection = await database.connect();
  try {
    (await connection.run(`
      CREATE TABLE daily_sales AS SELECT 'cedar' AS workspace_id, n::BIGINT AS id,
        DATE '2026-01-01' + n AS sold_on, value::DECIMAL(12,2) AS amount
      FROM (VALUES (0, 9.75), (1, 10.00), (2, 10.25), (3, 10.50), (4, 9.50), (5, 10.25), (6, 10.00),
        (7, 10.00), (8, 20.50), (9, 20.75), (10, 21.00), (12, 10.00), (13, 30.25), (14, 10.00), (15, 10.00)
      ) AS sample(n, value);
    `)).closeSync();

    const host = {
      authorize: () => ({
        dataset: model, workspace_id: 'cedar', metrics: ['revenue'], dimensions: ['day'], profiles: [],
        snapshot: { id: 'sales-january', observed_at: '2026-01-17T00:00:01Z', complete: true,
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
    assert.equal(session.status, 'partial');
    const { series } = session.result;
    assert.equal(series.assessment_missing, 1);
    assert.deepEqual(series.changes, [{ start: '2026-01-09', confirmed_at: '2026-01-11', direction: 'up' }]);
    assert.equal(series.anomalies.find(item => item.period === '2026-01-14')?.observed, '30.25');
    console.log(JSON.stringify(session, null, 2));
  } finally {
    connection.closeSync();
  }
} finally {
  database.closeSync();
}
