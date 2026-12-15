// Licensed under the Apache License, Version 2.0.

// One local, synthetic report. Run from this checkout with npm run example.
import { analyzeRuns, profileRuns } from 'akidb-a';
import { loadEngine, withDirect, withFixture } from '../test/support/duckdb.mjs';
import { seed } from '../test/support/runs.mjs';

const engine = loadEngine();
const input = {
  dataset: 'agent_runs',
  period: { start: '2026-11-01', end_exclusive: '2026-12-01', timezone: 'UTC' },
  mode: 'exact', budget: { max_rows: 100, timeout_ms: 5000 },
};

await withFixture(engine, seed, file => withDirect(engine, file, async read => {
  // In an application, derive the workspace, grant and snapshot from the
  // current principal on every call. This demo has one local reader.
  const host = {
    authorize(plan, signal, operation) {
      signal.throwIfAborted();
      if (plan.period.start < '2026-11-01' || plan.period.end_exclusive > '2026-12-01') return null;
      if (operation === 'profile' && plan.group_by[0] !== 'day') return null;
      return {
        workspace_id: 'cedar',
        metrics: ['run_count', 'success_rate'], dimensions: ['model_id', 'day'],
        snapshot: { id: 'cedar-v1', cutoff_revision: 8n, observed_at: '2026-12-01T01:00:00Z', complete: true },
        budget: { max_rows: 100, timeout_ms: 5000, max_bytes: 64 * 1024 },
        read,
      };
    },
  };

  const chart = await analyzeRuns({
    ...input, metrics: ['success_rate', 'run_count'], group_by: ['model_id'], rollup: true,
  }, host);
  const days = await profileRuns({ ...input, field: 'day' }, host);
  console.log(JSON.stringify({ chart, days }, null, 2));
}));
