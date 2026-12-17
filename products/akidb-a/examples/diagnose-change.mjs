// Licensed under the Apache License, Version 2.0.

// Run after npm ci. The example creates an in-memory synthetic sales snapshot.
import assert from 'node:assert/strict';
import { DuckDBInstance } from '@duckdb/node-api';
import { getAnalysisEvidence, registerDataset, replayAnalysis, startAnalysis } from 'akidb-a';

const required = type => ({ type, nullable: false });
const model = registerDataset({
  dataset: 'sales', version: 1, grain: ['workspace_id', 'sale_id'], time_field: 'sold_on',
  columns: {
    workspace_id: required('VARCHAR'), sale_id: required('BIGINT'), sold_on: required('DATE'),
    region: required('VARCHAR'), amount: required('DECIMAL(24,2)'), paid: required('BOOLEAN'),
  },
  dimensions: { region: { column: 'region', version: 1 } },
  metrics: { revenue: { aggregation: 'sum', column: 'amount', unit: 'USD', version: 1 } },
});

const request = {
  goal: 'diagnose_change', dataset: model.dataset, metric: 'revenue', allowed_dimensions: ['region'],
  baseline_period: { start: '2026-10-01', end_exclusive: '2026-11-01' },
  period: { start: '2026-11-01', end_exclusive: '2026-12-01' },
};

const database = await DuckDBInstance.create(':memory:', { threads: '1', enable_external_access: 'false' });
try {
  const connection = await database.connect();
  try {
    (await connection.run(`
      CREATE TABLE sales(workspace_id VARCHAR, sale_id BIGINT, sold_on DATE,
        region VARCHAR, amount DECIMAL(24,2), paid BOOLEAN);
      INSERT INTO sales VALUES
        ('cedar', 1, '2026-10-01', 'North', 9007199254740993.10, true),
        ('cedar', 2, '2026-11-01', 'North', 9007199254740993.15, true),
        ('cedar', 3, '2026-11-04', 'South', 6.25, true),
        ('cedar', 4, '2026-10-05', 'West', 1.10, true),
        ('cedar', 5, '2026-11-07', 'West', 100.00, false),
        ('other', 6, '2026-11-07', 'West', 1000.00, true);
    `)).closeSync();

    const host = {
      // This example keeps its snapshot open and unchanged for both runs.
      retain_for_replay: true,
      analysis_budget: { max_queries: 10, max_candidate_dimensions: 1 },
      authorize: () => ({
        dataset: model, workspace_id: 'cedar', metrics: ['revenue'], dimensions: ['region'], profiles: [],
        reuse: { principal_id: 'example', policy_version: 'paid-v1', source_version: 'v1', data_revision: 'oct-nov' },
        snapshot: {
          id: 'sales-oct-nov', observed_at: '2026-12-01T00:00:01Z', complete: true,
          coverage: { start: request.baseline_period.start, end_exclusive: request.period.end_exclusive },
        },
        constraints: [{ column: 'paid', op: 'eq', value: 'true' }],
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
    assert.equal(session.result.outcome, 'verified');
    assert.deepEqual(session.result.claims.filter(claim => Object.hasOwn(claim.group, 'region'))
      .map(claim => [claim.group.region, claim.delta, claim.total_delta]), [
      ['South', '6.25', '5.20'], ['West', '-1.10', '5.20'], ['North', '0.05', '5.20'],
    ]);
    const first = session.result.claim_graph[0].evidence_indices[0];
    const evidence = session.result.evidence[first];
    assert.equal(await getAnalysisEvidence(model, session, evidence.evidence_id, host), evidence);
    const replay = await (await replayAnalysis(model, session, host)).result;
    assert.equal(replay.status, 'completed');
    assert.equal(replay.result.manifest.replay_of, session.session_id);
    assert.equal(replay.result.manifest.result_fingerprint, session.result.manifest.result_fingerprint);
    console.log(JSON.stringify(session, null, 2));
  } finally {
    connection.closeSync();
  }
} finally {
  database.closeSync();
}
