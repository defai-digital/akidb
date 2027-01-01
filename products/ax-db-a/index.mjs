// Licensed under the Apache License, Version 2.0.

import './src/node-version.mjs';

export { createAnalyticsRuntime } from './src/runtime.mjs';
export { registerDataset } from './src/catalog.mjs';
export { analyze, profileDataset } from './src/analysis.mjs';
export { getAnalysisEvidence, replayAnalysis, startAnalysis } from './src/analysis-session.mjs';
export { exportAnalysisReceipt, importAnalysisReceipt } from './src/analysis-replay.mjs';
export { importSemanticModel } from './src/import.mjs';
export { buildRollup } from './src/rollup.mjs';
export { adviseRollups } from './src/rollup-advisor.mjs';
export { verifyRunEvidence } from './src/evidence.mjs';
export { comparePeriods, detectAnomalies, explainChange, correlate, compareGroups } from './src/statistics.mjs';
export { backtestForecast } from './src/forecast.mjs';
export { openRunMaterialization } from './src/refresh.mjs';
export { openMetricMaterialization } from './src/metric-refresh.mjs';
export { openTaskFeed } from './src/task-feed.mjs';
export { agentRuns, AnalysisError } from './src/contract.mjs';
export { analyzeRuns, analyzeRunsWithEvidence, profileRuns } from './src/runs.mjs';
export { stageAkidbSSnapshot } from './src/source-ax-db-s.mjs';

function quoteIdentifier(name) {
  if (typeof name !== 'string' || !name.length || name.includes('\0')) {
    throw new TypeError('dimension names must be nonempty identifiers');
  }
  return '"' + name.replaceAll('"', '""') + '"';
}

/** Compile grouped row counts over a trusted, authorized DuckDB SELECT. */
export function compileCountRollup({ sourceSql, dimensions, groupingSets }) {
  if (typeof sourceSql !== 'string' || !sourceSql.trim() || sourceSql.trimEnd().endsWith(';')) {
    throw new TypeError('sourceSql must be a trusted SELECT without a statement terminator');
  }
  if (!Array.isArray(dimensions) || !dimensions.length || dimensions.length > 63) {
    throw new RangeError('GROUPING_ID requires 1 to 63 dimensions');
  }
  if (!Array.isArray(groupingSets) || !groupingSets.length) {
    throw new TypeError('at least one grouping set is required');
  }

  const outputNames = new Set(['grouping_id', 'row_count']);
  const columns = new Map();
  for (const name of dimensions) {
    const column = quoteIdentifier(name);
    const foldedName = name.replace(/[A-Z]/g, char => char.toLowerCase());
    if (outputNames.has(foldedName)) {
      throw new TypeError('dimension names must be unique and distinct from result fields');
    }
    outputNames.add(foldedName);
    columns.set(name, column);
  }

  const seen = new Set();
  const grouped = new Set();
  const sets = Array.from(groupingSets, set => {
    if (!Array.isArray(set)) throw new TypeError('a grouping set must be an array');
    const unique = new Set(set);
    if (unique.size !== set.length || [...unique].some(name => !columns.has(name))) {
      throw new TypeError('each grouping set must reference distinct declared dimensions');
    }
    const names = dimensions.filter(name => unique.has(name));
    const sql = '(' + names.map(name => columns.get(name)).join(', ') + ')';
    if (seen.has(sql)) throw new TypeError('grouping sets must be unique');
    seen.add(sql);
    for (const name of names) grouped.add(name);
    return sql;
  });
  if (grouped.size !== columns.size) {
    throw new TypeError('every dimension must appear in at least one grouping set');
  }

  const projection = [...columns.values()].join(', ');
  return (
    `SELECT ${projection}, grouping_id(${projection}) AS grouping_id, count(*) AS row_count\n` +
    `FROM (\n${sourceSql}\n) AS akidb_a_source\n` +
    `GROUP BY GROUPING SETS (${sets.join(', ')})`
  );
}
