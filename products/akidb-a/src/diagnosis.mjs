// Licensed under the Apache License, Version 2.0.

import { AnalysisError, check } from './contract.mjs';
import { decomposeRatioChange } from './ratio-change.mjs';
import { explainChange } from './statistics.mjs';

const invalidResult = condition => check(condition, 'INVALID_RESULT');
const units = text => BigInt(text.replace('.', ''));
const magnitude = number => number < 0n ? -number : number;

function scope(result, metric, ratio) {
  invalidResult(result?.exact === true && Array.isArray(result.rows) && result.groups_evaluated === result.rows.length);
  if (ratio) {
    invalidResult(Array.isArray(result.ratio_components) && result.ratio_components.length === result.rows.length);
    return { rows: result.rows, values: result.ratio_components };
  }
  return { rows: result.rows, values: result.rows.map(row => row[metric]) };
}

function unionCells(before, after, dimension, zero) {
  const cells = new Map();
  for (const [side, { rows, values }] of [['before', before], ['after', after]]) {
    const seen = new Set();
    for (const [index, row] of rows.entries()) {
      const key = row[dimension];
      invalidResult(!seen.has(key));
      seen.add(key);
      const cell = cells.get(key) ?? { key: [key], before: zero, after: zero };
      // A value in an existing cell remains NULL. Only a cell absent
      // from an entire side is a zero contribution on that side.
      cell[side] = values[index];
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
  const ratio = aggregation === 'ratio_of_sums';
  const claims = [];
  const evidence = [];
  const warnings = new Set();
  const finish = outcome => ({ outcome, claims, evidence, warnings: [...warnings] });
  if (aggregation !== 'count' && aggregation !== 'sum' && !ratio) {
    warnings.add('NON_ADDITIVE_METRIC');
    return finish('insufficient_data');
  }
  if (ratio && !request.allow_ratio_contributions) {
    warnings.add('RATIO_CONTRIBUTIONS_NOT_AUTHORIZED');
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

  const queryOptions = ratio ? { ratioComponents: true } : undefined;
  const isMissing = value => ratio ? value.numerator === null || value.denominator === null : value === null;
  const zero = ratio ? { numerator: '0', denominator: '0' } : '0';
  async function pair(groupBy) {
    const before = await execute(request.baseline_period, groupBy, queryOptions);
    const after = await execute(request.period, groupBy, queryOptions);
    for (const entry of [before, after]) {
      evidence.push(entry.evidence);
      for (const warning of entry.result.warnings) warnings.add(warning);
    }
    return { before: scope(before.result, metric, ratio), after: scope(after.result, metric, ratio),
      ids: [before.evidence.evidence_id, after.evidence.evidence_id] };
  }

  const total = await pair([]);
  invalidResult(total.before.rows.length === 1 && total.after.rows.length === 1);
  const [before_total] = total.before.values;
  const [after_total] = total.after.values;
  if (warnings.has('OUTSIDE_COVERAGE') || warnings.has('COVERAGE_UNKNOWN')) {
    return finish('insufficient_data');
  }
  if (isMissing(before_total) || isMissing(after_total)) {
    warnings.add(ratio ? 'MISSING_RATIO_COMPONENTS' : 'MISSING_METRIC_TOTAL');
    return finish('insufficient_data');
  }
  const context = { aggregation, scale, before_total, after_total };
  const ratioTotals = { before: before_total, after: after_total };
  let change;
  try {
    change = ratio ? decomposeRatioChange(ratioTotals) : explainChange({ ...context, dimensions: ['total'],
      rows: [{ key: [null], before: before_total, after: after_total }] });
  } catch (error) {
    if (!(error instanceof AnalysisError) || error.code !== 'UNDEFINED_RATIO') throw error;
    warnings.add('UNDEFINED_RATIO');
    return finish('insufficient_data');
  }
  const { difference: totalDelta } = change;
  const denominator = Number(units(totalDelta));
  const unchanged = ratio ? change.unchanged : denominator === 0;

  function claim(group, delta, evidence_ids, share) {
    return { claim_id: 'c' + (claims.length + 1), type: ratio ? 'ratio_contribution' : 'additive_contribution', group, delta,
      total_delta: totalDelta, contribution_share: share === 0 ? 0 : share,
      unit: request.unit, evidence_ids, verification: 'reconciled', causal_claim: false };
  }
  claims.push(claim({}, totalDelta, total.ids, unchanged ? null : 1));
  if (unchanged) warnings.add('ZERO_TOTAL_CHANGE');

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
    const rows = unionCells(grouped.before, grouped.after, dimension, zero);
    if (rows.some(row => isMissing(row.before) || isMissing(row.after))) {
      partial = true;
      warnings.add('MISSING_DIMENSION_VALUES');
      continue;
    }
    let result;
    try {
      result = ratio ? decomposeRatioChange({ ...ratioTotals, rows }) :
        explainChange({ ...context, dimensions: [dimension], rows });
    } catch (error) {
      if (!(error instanceof AnalysisError) || !['LIMIT_EXCEEDED', 'UNDEFINED_RATIO'].includes(error.code)) throw error;
      // A full input can exceed the statistical operator's own cell or
      // key-byte cap. A truncated set cannot reconcile the two totals.
      partial = true;
      warnings.add(error.code === 'LIMIT_EXCEEDED' ? 'DIMENSION_CELL_LIMIT' : 'UNDEFINED_RATIO_DIMENSION');
      continue;
    }
    for (const warning of result.warnings ?? []) warnings.add(warning);
    const ranked = ratio ? result.contributions : rank(result.contributions);
    if (ranked.length) rankedDimensions++;
    if (ranked.length > top_k) warnings.add('TOP_K_TRUNCATED');
    for (const { key: [key], difference, share } of ranked.slice(0, top_k)) {
      const contribution = ratio ? share : unchanged ? null : Number(units(difference)) / denominator;
      claims.push(claim({ [dimension]: key }, difference, [...total.ids, ...grouped.ids], contribution));
    }
  }
  if (rankedDimensions > 1) warnings.add('INDEPENDENT_DIMENSION_BREAKDOWNS');
  return finish(partial ? 'partial' : 'verified');
}
