// Licensed under the Apache License, Version 2.0.

import { AnalysisError, check } from './contract.mjs';
import { explainChange } from './statistics.mjs';

const invalidResult = condition => check(condition, 'INVALID_RESULT');
const units = text => BigInt(text.replace('.', ''));
const magnitude = number => number < 0n ? -number : number;

function scope(result) {
  invalidResult(result?.exact === true && Array.isArray(result.rows) && result.groups_evaluated === result.rows.length);
  return result.rows;
}

function unionCells(before, after, dimension, metric) {
  const cells = new Map();
  for (const [side, rows] of [['before', before], ['after', after]]) {
    const seen = new Set();
    for (const row of rows) {
      const key = row[dimension];
      invalidResult(!seen.has(key));
      seen.add(key);
      const cell = cells.get(key) ?? { key: [key], before: '0', after: '0' };
      // A value in an existing cell remains NULL. Only a cell absent
      // from an entire side is a zero contribution on that side.
      cell[side] = row[metric];
      cells.set(key, cell);
    }
  }
  return [...cells.values()];
}

function rank(contributions) {
  return contributions.map(cell => ({ ...cell, magnitude: magnitude(units(cell.difference)) }))
    .sort((a, b) => {
      if (a.magnitude !== b.magnitude) return a.magnitude > b.magnitude ? -1 : 1;
      const [left] = a.key;
      const [right] = b.key;
      if (left === right) return 0;
      if (left === null) return 1;
      if (right === null) return -1;
      return left < right ? -1 : 1;
    });
}

/** Reconcile a change against independent totals before exposing any attribution. */
export async function runDiagnosis(model, request, execute, { coverageWarning } = {}) {
  check(request.baseline_period);
  const metric = request.metric;
  const definition = model.metrics[metric];
  const { aggregation } = definition;
  const claims = [];
  const evidence = [];
  const warnings = new Set();
  const finish = outcome => ({ outcome, claims, evidence, warnings: [...warnings] });
  if (aggregation !== 'count' && aggregation !== 'sum') {
    warnings.add('NON_ADDITIVE_METRIC');
    return finish('insufficient_data');
  }
  if (coverageWarning) {
    warnings.add(coverageWarning);
    return finish('insufficient_data');
  }

  // Each complete reconciliation needs both period reads. Leave spare
  // queries unused when the rest of a pair cannot fit in this session.
  const { max_queries, top_k } = request.budget;
  check(max_queries >= 2, 'LIMIT_EXCEEDED');
  const scale = aggregation === 'sum'
    ? Number(/^DECIMAL\(\d+,(\d+)\)$/.exec(model.columns[definition.column].type)?.[1] ?? 0) : 0;

  async function pair(groupBy) {
    const before = await execute(request.baseline_period, groupBy);
    const after = await execute(request.period, groupBy);
    for (const entry of [before, after]) {
      evidence.push(entry.evidence);
      for (const warning of entry.result.warnings) warnings.add(warning);
    }
    return { before: scope(before.result), after: scope(after.result),
      ids: [before.evidence.evidence_id, after.evidence.evidence_id] };
  }

  const total = await pair([]);
  invalidResult(total.before.length === 1 && total.after.length === 1);
  const before_total = total.before[0][metric];
  const after_total = total.after[0][metric];
  if (warnings.has('OUTSIDE_COVERAGE') || warnings.has('COVERAGE_UNKNOWN')) {
    return finish('insufficient_data');
  }
  if (before_total === null || after_total === null) {
    warnings.add('MISSING_METRIC_TOTAL');
    return finish('insufficient_data');
  }
  const context = { aggregation, scale, before_total, after_total };
  const { difference: totalDelta } = explainChange({ ...context, dimensions: ['total'],
    rows: [{ key: [null], before: before_total, after: after_total }] });
  const denominator = Number(units(totalDelta));

  function claim(group, delta, evidence_ids) {
    const share = denominator ? Number(units(delta)) / denominator : null;
    return { claim_id: 'c' + (claims.length + 1), type: 'additive_contribution', group, delta,
      total_delta: totalDelta, contribution_share: share === 0 ? 0 : share,
      unit: request.unit, evidence_ids, verification: 'reconciled', causal_claim: false };
  }
  claims.push(claim({}, totalDelta, total.ids));
  if (!denominator) warnings.add('ZERO_TOTAL_CHANGE');

  const dims = request.allowed_dimensions.slice(0, Math.floor((max_queries - 2) / 2));
  let partial = dims.length !== request.allowed_dimensions.length;
  if (partial) warnings.add('QUERY_BUDGET_LIMIT');
  let rankedDimensions = 0;
  for (const dimension of dims) {
    const grouped = await pair([dimension]);
    if (warnings.has('OUTSIDE_COVERAGE') || warnings.has('COVERAGE_UNKNOWN')) {
      // A later response that cannot establish coverage invalidates the
      // premise of the whole comparison, including the totals.
      claims.length = 0;
      const reason = warnings.has('OUTSIDE_COVERAGE') ? 'OUTSIDE_COVERAGE' : 'COVERAGE_UNKNOWN';
      warnings.clear();
      warnings.add(reason);
      return finish('insufficient_data');
    }
    const rows = unionCells(grouped.before, grouped.after, dimension, metric);
    if (rows.some(row => row.before === null || row.after === null)) {
      partial = true;
      warnings.add('MISSING_DIMENSION_VALUES');
      continue;
    }
    let result;
    try {
      result = explainChange({ ...context, dimensions: [dimension], rows });
    } catch (error) {
      if (!(error instanceof AnalysisError) || error.code !== 'LIMIT_EXCEEDED') throw error;
      // A full input can exceed the statistical operator's own cell or
      // key-byte cap. A truncated set cannot reconcile the two totals.
      partial = true;
      warnings.add('DIMENSION_CELL_LIMIT');
      continue;
    }
    for (const warning of result.warnings) warnings.add(warning);
    const ranked = rank(result.contributions);
    if (ranked.length) rankedDimensions++;
    if (ranked.length > top_k) warnings.add('TOP_K_TRUNCATED');
    for (const { key: [key], difference } of ranked.slice(0, top_k)) {
      claims.push(claim({ [dimension]: key }, difference, [...total.ids, ...grouped.ids]));
    }
  }
  if (rankedDimensions > 1) warnings.add('INDEPENDENT_DIMENSION_BREAKDOWNS');
  return finish(partial ? 'partial' : 'verified');
}
