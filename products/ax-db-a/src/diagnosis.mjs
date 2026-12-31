// Licensed under the Apache License, Version 2.0.

import { AnalysisError, check } from './contract.mjs';
import { decomposeRatioChange } from './ratio-change.mjs';
import { additiveChange } from './statistics.mjs';

const invalidResult = condition => check(condition, 'INVALID_RESULT');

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

/** Reconcile a change against independent totals before exposing any attribution. */
export async function runDiagnosis(model, request, execute, { coverageWarning, remainingQueries } = {}) {
  check(request.baseline_period);
  const metric = request.metric;
  const definition = model.metrics[metric];
  const { aggregation } = definition;
  const ratio = aggregation === 'ratio_of_sums';
  const claims = [];
  const remainders = [];
  const evidence = [];
  const warnings = new Set();
  const finish = outcome => ({ outcome, claims, evidence, warnings: [...warnings],
    ...(remainders.length && outcome !== 'insufficient_data' && { remainders }) });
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
  const { max_queries, max_depth, top_k } = request.budget;
  check(max_queries >= 2, 'LIMIT_EXCEEDED');
  const scale = aggregation === 'sum'
    ? Number(/^DECIMAL\(\d+,(\d+)\)$/.exec(model.columns[definition.column].type)?.[1] ?? 0) : 0;

  const queryOptions = ratio ? { ratioComponents: true } : undefined;
  const isMissing = value => ratio ? value.numerator === null || value.denominator === null : value === null;
  const zero = ratio ? { numerator: '0', denominator: '0' } : '0';
  async function pair(groupBy, path, ancestors) {
    const options = path ? { ...queryOptions, path, ...(ancestors && { ancestors }) } : queryOptions;
    const before = await execute(request.baseline_period, groupBy, options);
    const after = await execute(request.period, groupBy, options);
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
    change = ratio ? decomposeRatioChange(ratioTotals) : additiveChange({ ...context, dimensions: ['total'],
      rows: [{ key: [null], before: before_total, after: after_total }] });
  } catch (error) {
    if (!(error instanceof AnalysisError) || error.code !== 'UNDEFINED_RATIO') throw error;
    warnings.add('UNDEFINED_RATIO');
    return finish('insufficient_data');
  }
  const { difference: totalDelta } = change;
  const unchanged = ratio ? change.unchanged : change.before_total === change.after_total;

  function claim(scope, delta, evidence_ids, share, parent, selection) {
    return { claim_id: 'c' + (claims.length + remainders.length + 1),
      type: ratio ? 'ratio_contribution' : 'additive_contribution', ...scope, delta,
      ...(parent && { parent_claim_id: parent.claim_id }),
      total_delta: parent?.delta ?? totalDelta, contribution_share: share,
      ...(selection && { dimension_selection: selection }),
      unit: request.unit, evidence_ids, verification: 'reconciled', causal_claim: false };
  }
  claims.push(claim({ group: {} }, totalDelta, total.ids, unchanged ? null : 1));
  if (unchanged) warnings.add('ZERO_TOTAL_CHANGE');

  let partial = false;
  let rankedDimensions = 0;
  if (request.dimension_order === 'adaptive') {
    warnings.add('ADAPTIVE_SELECTION');
    let branch;
    const chosen = [];
    for (let level = 0; level < request.allowed_dimensions.length; level++) {
      const remaining = request.allowed_dimensions.filter(dimension => !chosen.includes(dimension));
      if (!remaining.length) break;
      if (level >= max_depth) {
        partial = true;
        warnings.add('DEPTH_LIMIT');
        break;
      }
      if ((remainingQueries?.() ?? max_queries - evidence.length) < 2 * remaining.length) {
        partial = true;
        warnings.add('QUERY_BUDGET_LIMIT');
        break;
      }
      const parent = branch?.claim;
      const path = parent?.group;
      const ancestors = chosen.slice();
      const levelEvidence = evidence.length;
      const candidates = [];
      let failed = false;
      for (const dimension of remaining) {
        const evidenceStart = evidence.length;
        let grouped;
        try {
          grouped = await pair([dimension], path, level ? ancestors : undefined);
        } catch (error) {
          if (!(error instanceof AnalysisError) || error.code !== 'LIMIT_EXCEEDED') throw error;
          partial = true;
          const exhausted = remainingQueries?.() === 0;
          warnings.add(exhausted ? 'QUERY_BUDGET_LIMIT' : 'DIMENSION_CELL_LIMIT');
          failed = true;
          break;
        }
        if (warnings.has('OUTSIDE_COVERAGE') || warnings.has('COVERAGE_UNKNOWN')) {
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
          failed = true;
          break;
        }
        let result;
        try {
          result = ratio ? decomposeRatioChange({ ...ratioTotals, rows }, top_k,
            branch && { before: branch.before, after: branch.after, delta: parent.delta }, request.drill_down, true) :
            additiveChange({ ...context, before_total: branch?.before ?? before_total,
              after_total: branch?.after ?? after_total, dimensions: [dimension], rows }, top_k, true);
          invalidResult(result.difference === (parent?.delta ?? totalDelta));
          invalidResult(!result.contributions.length || result.leading_magnitude !== undefined);
        } catch (error) {
          if (!(error instanceof AnalysisError) || !['LIMIT_EXCEEDED', 'UNDEFINED_RATIO'].includes(error.code)) throw error;
          partial = true;
          warnings.add(error.code === 'LIMIT_EXCEEDED' ? 'DIMENSION_CELL_LIMIT' : 'UNDEFINED_RATIO_DIMENSION');
          failed = true;
          break;
        }
        const leading = result.contributions[0];
        candidates.push({ dimension, grouped, rows, result,
          evidenceStart, evidenceEnd: evidence.length,
          leading_contribution: leading ? leading.difference : result.difference,
          magnitude: leading ? result.leading_magnitude : { numerator: 0n, denominator: 1n } });
      }
      if (failed) {
        for (let index = levelEvidence; index < evidence.length; index++) {
          evidence[index] = { ...evidence[index], candidate: true };
        }
        break;
      }
      let selected = candidates[0];
      for (const candidate of candidates.slice(1)) {
        if (candidate.magnitude.numerator * selected.magnitude.denominator >
          selected.magnitude.numerator * candidate.magnitude.denominator) selected = candidate;
      }
      for (const candidate of candidates) {
        if (candidate === selected) continue;
        for (let index = candidate.evidenceStart; index < candidate.evidenceEnd; index++) {
          evidence[index] = { ...evidence[index], candidate: true };
        }
      }
      const dimension = selected.dimension;
      const { grouped, rows, result } = selected;
      for (const warning of result.warnings ?? []) warnings.add(warning);
      if (result.contributions.length) rankedDimensions++;
      const ids = [...(parent?.evidence_ids ?? total.ids), ...grouped.ids];
      const first = claims.length;
      const dimension_selection = { order: 'adaptive',
        candidates: candidates.map(candidate => ({ dimension: candidate.dimension,
          leading_contribution: candidate.leading_contribution })) };
      for (const { key: [key], difference, share } of result.contributions) {
        claims.push(claim({ group: { ...parent?.group, [dimension]: key } }, difference, ids, share, parent,
          dimension_selection));
      }
      if (result.remainder) {
        warnings.add('TOP_K_TRUNCATED');
        const { omitted_groups, difference, share } = result.remainder;
        remainders.push(claim({ dimension, omitted_groups }, difference, ids, share, parent, dimension_selection));
      }
      chosen.push(dimension);
      // A level without displayed groups ends the path, even at the last
      // dimension, so the published levels match the stop reason.
      if (claims.length === first) {
        warnings.add(result.leaderBelowPrecision ? 'LEADER_BELOW_DISPLAY_PRECISION' : 'NO_DISPLAYED_CONTRIBUTION');
        break;
      }
      if (level + 1 < request.allowed_dimensions.length) {
        const leaders = claims.slice(first, first + 1);
        if (!leaders.length || !/[1-9]/.test(leaders[0].delta)) {
          warnings.add(result.leaderBelowPrecision ? 'LEADER_BELOW_DISPLAY_PRECISION' : 'NO_DISPLAYED_CONTRIBUTION');
          break;
        }
        const { before, after } = rows.find(row => row.key[0] === leaders[0].group[dimension]);
        branch = { claim: leaders[0], before, after };
      } else branch = undefined;
    }
  } else {
  const twoBranches = request.drill_down && Object.hasOwn(request, 'max_branches') && request.max_branches === 2;
  let frontier = [undefined];
  dimensions: for (const [level, dimension] of request.allowed_dimensions.entries()) {
    if (request.drill_down && level >= max_depth) {
      partial = true;
      warnings.add('DEPTH_LIMIT');
      break;
    }
    const nextFrontier = [];
    for (const branch of frontier) {
      if ((remainingQueries?.() ?? max_queries - evidence.length) < 2) {
        partial = true;
        warnings.add('QUERY_BUDGET_LIMIT');
        break dimensions;
      }
      const parent = branch?.claim;
      let grouped;
      try {
        grouped = await pair([dimension], parent?.group);
      } catch (error) {
        if (!(error instanceof AnalysisError) || error.code !== 'LIMIT_EXCEEDED') throw error;
        partial = true;
        const exhausted = remainingQueries?.() === 0;
        warnings.add(exhausted ? 'QUERY_BUDGET_LIMIT' : 'DIMENSION_CELL_LIMIT');
        if (exhausted || request.drill_down) break dimensions;
        continue;
      }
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
        if (request.drill_down) break dimensions;
        continue;
      }
      let result;
      try {
        result = ratio ? decomposeRatioChange({ ...ratioTotals, rows }, top_k,
          branch && { before: branch.before, after: branch.after, delta: parent.delta }, request.drill_down) :
          additiveChange({ ...context, before_total: branch?.before ?? before_total,
            after_total: branch?.after ?? after_total, dimensions: [dimension], rows }, top_k);
        invalidResult(result.difference === (parent?.delta ?? totalDelta));
      } catch (error) {
        if (!(error instanceof AnalysisError) || !['LIMIT_EXCEEDED', 'UNDEFINED_RATIO'].includes(error.code)) throw error;
        // A full input can exceed the statistical operator's own cell or
        // key-byte cap. A truncated set cannot reconcile the two totals.
        partial = true;
        warnings.add(error.code === 'LIMIT_EXCEEDED' ? 'DIMENSION_CELL_LIMIT' : 'UNDEFINED_RATIO_DIMENSION');
        if (request.drill_down) break dimensions;
        continue;
      }
      for (const warning of result.warnings ?? []) warnings.add(warning);
      if (result.contributions.length) rankedDimensions++;
      const ids = [...(parent?.evidence_ids ?? total.ids), ...grouped.ids];
      const first = claims.length;
      for (const { key: [key], difference, share } of result.contributions) {
        claims.push(claim({ group: { ...parent?.group, [dimension]: key } }, difference, ids, share, parent));
      }
      if (result.remainder) {
        warnings.add('TOP_K_TRUNCATED');
        const { omitted_groups, difference, share } = result.remainder;
        remainders.push(claim({ dimension, omitted_groups }, difference, ids, share, parent));
      }
      if (request.drill_down && level + 1 < request.allowed_dimensions.length) {
        // Select only displayed, nonzero groups. The opt-in mode widens
        // the root once and then follows one child per surviving path.
        const leaders = twoBranches
          ? claims.slice(first).filter(cell => /[1-9]/.test(cell.delta)).slice(0, level === 0 ? 2 : 1)
          : claims.slice(first, first + 1);
        if (!twoBranches && (!leaders.length || !/[1-9]/.test(leaders[0].delta))) {
          warnings.add(result.leaderBelowPrecision ? 'LEADER_BELOW_DISPLAY_PRECISION' : 'NO_DISPLAYED_CONTRIBUTION');
          break dimensions;
        }
        for (const leader of leaders) {
          // Retain exact components for ratios so every child reconciles
          // using the original global weights.
          const { before, after } = rows.find(row => row.key[0] === leader.group[dimension]);
          nextFrontier.push({ claim: leader, before, after });
        }
      }
    }
    if (request.drill_down && level + 1 < request.allowed_dimensions.length) {
      if (!nextFrontier.length) {
        warnings.add('NO_DISPLAYED_CONTRIBUTION');
        break;
      }
      frontier = nextFrontier;
    }
  }
  }
  if (!request.drill_down && rankedDimensions > 1) warnings.add('INDEPENDENT_DIMENSION_BREAKDOWNS');
  return finish(partial ? 'partial' : 'verified');
}
