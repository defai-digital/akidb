// Licensed under the Apache License, Version 2.0.

import { agentRuns } from './contract.mjs';

// Only a validated plan reaches this function. The relation is fixed.
// Explicit binary comparisons keep workspace and run IDs case-sensitive
// even when the host uses a case-insensitive default collation.
const types = Object.entries(agentRuns.columns)
  .map(([key, column]) => `typeof(first("${key}")) = '${column.type}'`).join('\n     AND ');

export function queryRuns(plan, access, partition, citedIds) {
  const keys = plan.group_by.map(key => `"${key}"`);
  const dimensions = keys.join(', ');
  const grouping = plan.rollup ? `GROUP BY ROLLUP (${dimensions})`
    : keys.length ? `GROUP BY ${dimensions}` : '';
  const level = plan.rollup ? `grouping_id(${dimensions})` : '0::BIGINT';
  const wins = plan.metrics.includes('success_rate')
    ? "count(*) FILTER (WHERE outcome = 'succeeded')" : '0::BIGINT';
  const projection = keys.length ? dimensions + ', ' : '';
  const order = ['level_id', ...keys].map(k => k + ' ASC NULLS LAST').join(', ');
  const partitioned = access.partitions > 1;
  const subset = partitioned ? ' AND hash(run_id) % ?::UBIGINT = ?::UBIGINT' : '';
  // Check membership on the very same latest-state population. Joining the
  // references to these rows would duplicate runs that cite several chunks.
  const membership = citedIds ? `(SELECT count(*) FROM eligible WHERE run_id COLLATE "binary" IN
         (${citedIds.map(() => '?::VARCHAR').join(', ')})) AS cited_runs, ` : '';

  // Detect conflicts across *all* visible revisions, including a superseded
  // or out-of-period state. FIRST makes shape a one-row aggregate even
  // on an empty view. Partition by run so conflicts never cross a boundary.
  const sql = `WITH shape AS (
  SELECT ${types} AS valid_schema FROM main.agent_runs WHERE false
), states AS (
  SELECT DISTINCT run_id COLLATE "binary" AS run_id, revision,
         agent_id COLLATE "binary" AS agent_id, model_id COLLATE "binary" AS model_id,
         completed_at, outcome COLLATE "binary" AS outcome
  FROM main.agent_runs
  WHERE workspace_id COLLATE "binary" = ?::VARCHAR AND (revision <= ?::BIGINT OR revision IS NULL)${subset}
), ordered AS MATERIALIZED (
  SELECT *, row_number() OVER history AS position,
         lag(revision) OVER history = revision AS conflict
  FROM states
  WINDOW history AS (PARTITION BY run_id ORDER BY revision DESC NULLS LAST)
), integrity AS (
  SELECT count(*) FILTER (WHERE conflict) AS conflicts,
         count(*) FILTER (WHERE run_id IS NULL OR run_id = '' OR revision IS NULL OR revision < 0
             OR NOT isfinite(completed_at)
             OR (outcome IN ('succeeded', 'failed') AND completed_at IS NULL)) AS invalid
  FROM ordered
), eligible AS (
  SELECT ${citedIds ? 'run_id, ' : ''}agent_id, model_id, strftime(completed_at, '%Y-%m-%d') AS "day", outcome
  FROM ordered
  WHERE position = 1 AND outcome IN ('succeeded', 'failed')
    AND completed_at >= ?::TIMESTAMP AND completed_at < ?::TIMESTAMP
), answers AS (
  SELECT ${projection}${level} AS level_id, ${wins} AS wins, count(*) AS runs
  FROM eligible ${grouping}
)
SELECT valid_schema, conflicts, invalid, coalesce(output_rows, 0) AS output_rows,
       ${membership}${projection}level_id, wins, runs
FROM shape CROSS JOIN integrity
LEFT JOIN (SELECT *, count(*) OVER () AS output_rows FROM answers) AS result ON true
ORDER BY ${order}
LIMIT ?::BIGINT`;
  const bindings = [
    access.workspace, access.cutoff,
    ...(partitioned ? [BigInt(access.partitions), BigInt(partition)] : []),
    plan.period.start, plan.period.end_exclusive,
    ...(citedIds ?? []),
    BigInt(plan.budget.max_rows + 1),
  ];
  return { sql, bindings };
}
