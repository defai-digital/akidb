// Licensed under the Apache License, Version 2.0.

import { anomalyBucketStarts, bucketDistance, bucketStart, maxAnomalyBuckets } from './analysis-calendar.mjs';
import { claimGraph, resultFingerprint, verifyAnalysisDraft } from './analysis-fingerprint.mjs';
import { planDetails, plannerVersion } from './analysis-manifest.mjs';
import { copyAnomalyMinimumDeviations, validateSeasonalMadMethod, verifyAnomalyResult } from './anomaly-method.mjs';
import { requireModel } from './catalog.mjs';
import { comparisonScope, groupNames, validateComparison } from './comparison-contract.mjs';
import { compareKeys } from './contribution-ranking.mjs';
import { copyPopulationGate, validatePopulation } from './population-gate.mjs';
import { digest } from './runtime.mjs';
import {
  AnalysisError, check, checkObservation, fields, freeze, identifier, items, names, periodOf, positive,
} from './contract.mjs';

const budgets = {
  max_queries: 40, timeout_ms: 120_000, max_depth: 3, top_k: 10, max_candidate_dimensions: 5,
};
const budgetKeys = Object.keys(budgets);
const resolvedRequests = new WeakMap();
const errors = new Set(['ACCESS_DENIED', 'INCOMPLETE_SOURCE', 'INVALID_SOURCE', 'INVALID_RESULT',
  'INVALID_GRAIN', 'INVALID_RELATIONSHIP', 'LIMIT_EXCEEDED', 'OWNER_BUSY', 'TIMEOUT', 'EXECUTION_FAILED']);
export const isAnalysisSessionFailure = code => errors.has(code);
const sha256 = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const decimal = value => identifier(value) && /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(value);
const has = (object, key) => Object.hasOwn(object, key);
const unsigned = number => Number.isSafeInteger(number) && number >= 0;
const recordCopy = input => Object.fromEntries(Object.getOwnPropertyNames(input).map(key => [key, input[key]]));

function period(input) {
  fields(input, ['start', 'end_exclusive'], ['timezone']);
  return periodOf({ timezone: 'UTC', ...recordCopy(input) });
}

export { anomalyBucketStarts, maxAnomalyBuckets };

function calendarScope(model, input, assessment, baseline) {
  const time_dimension = input.time_dimension;
  const dimension = model.dimensions[time_dimension];
  const bucket = dimension.bucket;
  check((bucket === 'day' || bucket === 'month') && !dimension.relationship &&
    dimension.column === model.time_field);
  check(baseline.end_exclusive === assessment.start);
  check([baseline.start, assessment.start, assessment.end_exclusive].every(day => bucketStart(day, bucket)));
  check(bucketDistance(baseline.start, assessment.end_exclusive, bucket) <= maxAnomalyBuckets, 'LIMIT_EXCEEDED');
  if (input.goal === 'profile_quality') return { time_dimension, bucket };
  const season_length = has(input, 'season_length') ? input.season_length : 1;
  check(positive(season_length) && season_length <= 366);
  return { time_dimension, bucket, season_length };
}

function sessionBudget(input, limits) {
  fields(input, [], budgetKeys);
  fields(limits, [], [...budgetKeys, 'max_rows', 'max_bytes']);
  return Object.fromEntries(budgetKeys.map(key => {
    const cap = has(limits, key) ? limits[key] : budgets[key];
    check(positive(cap), 'ACCESS_DENIED');
    const limit = Math.min(cap, budgets[key]);
    if (!has(input, key)) return [key, limit];
    check(positive(input[key]));
    check(input[key] <= limit, 'LIMIT_EXCEEDED');
    return [key, input[key]];
  }));
}

function goalFields(input) {
  const goal = Object.getOwnPropertyDescriptor(input ?? {}, 'goal')?.value;
  const common = ['goal', 'dataset', 'metric', 'period'];
  if (goal === 'compare_groups') {
    fields(input, [...common, 'group_dimension', 'unit_dimension', 'groups'], ['budget']);
    check(identifier(input.group_dimension) && identifier(input.unit_dimension));
  } else if (goal === 'discover_anomaly') {
    fields(input, [...common, 'baseline_period', 'time_dimension'], ['budget', 'season_length']);
  } else if (goal === 'profile_quality') {
    fields(input, [...common, 'baseline_period', 'time_dimension', 'allowed_dimensions'], ['budget']);
  } else {
    check(goal === 'diagnose_change');
    fields(input, [...common, 'allowed_dimensions'],
      ['baseline_period', 'budget', 'include_document_evidence', 'drill_down', 'max_branches', 'dimension_order']);
    if (has(input, 'drill_down')) check(typeof input.drill_down === 'boolean');
    if (has(input, 'max_branches')) {
      check(has(input, 'drill_down') && input.drill_down === true && [1, 2].includes(input.max_branches));
    }
    if (has(input, 'dimension_order')) {
      check(input.dimension_order === 'supplied' || input.dimension_order === 'adaptive');
      check(has(input, 'drill_down') && input.drill_down === true);
      check(!has(input, 'max_branches') || input.max_branches === 1);
    }
  }
  check(identifier(input.dataset) && identifier(input.metric));
  if (has(input, 'time_dimension')) check(identifier(input.time_dimension));
}

/** Copy the complete caller goal before authorization can yield to application code. */
export function copyAnalysisGoal(input) {
  goalFields(input);
  const copy = recordCopy(input);
  copy.period = period(input.period);
  if (input.goal === 'compare_groups') copy.groups = groupNames(input.groups);
  else copy.baseline_period = period(input.baseline_period);
  if (has(input, 'allowed_dimensions')) {
    copy.allowed_dimensions = items(input.allowed_dimensions, budgets.max_candidate_dimensions, 'LIMIT_EXCEEDED');
  }
  if (has(input, 'budget')) {
    fields(input.budget, [], budgetKeys);
    copy.budget = recordCopy(input.budget);
  }
  return copy;
}

/** Resolve a data-only goal against the registration and permissions supplied by the host. */
export function validateAnalysisRequest(input, grant) {
  goalFields(input);
  const anomaly = input.goal === 'discover_anomaly';
  const quality = input.goal === 'profile_quality';
  const compare = input.goal === 'compare_groups';
  check(grant && Array.isArray(grant.metrics) && Array.isArray(grant.dimensions), 'ACCESS_DENIED');
  const model = grant.dataset;
  requireModel(model);
  check(input.dataset === model.dataset && has(model.metrics, input.metric) &&
    grant.metrics.includes(input.metric), 'ACCESS_DENIED');
  const family = compare && comparisonScope(input, grant.comparison_design, model);
  const selected = compare ? [family.group_dimension, family.unit_dimension]
    : anomaly ? [input.time_dimension] : input.allowed_dimensions;
  const allowed = names(selected, Object.keys(model.dimensions), 'UNKNOWN_DIMENSION');
  check(allowed.every(name => grant.dimensions.includes(name)), 'ACCESS_DENIED');
  if (!anomaly) {
    check(allowed.every(name => {
      const dimension = model.dimensions[name];
      return dimension.relationship || dimension.column !== model.time_field;
    }));
  }
  if (quality) {
    check(has(model.dimensions, input.time_dimension), 'UNKNOWN_DIMENSION');
    check(grant.dimensions.includes(input.time_dimension) && allowed.every(name =>
      Array.isArray(grant.profiles) && grant.profiles.includes(name)), 'ACCESS_DENIED');
  }
  const budget = sessionBudget(has(input, 'budget') ? input.budget : {}, grant.budget ?? {});
  check(allowed.length <= budget.max_candidate_dimensions, 'LIMIT_EXCEEDED');
  if (compare) check(budget.max_depth >= 2, 'LIMIT_EXCEEDED');
  const wantsDocuments = has(input, 'include_document_evidence') ? input.include_document_evidence : false;
  check(typeof wantsDocuments === 'boolean');
  check(!wantsDocuments || grant.allow_document_evidence === true, 'ACCESS_DENIED');
  const snapshot = grant.snapshot;
  check(snapshot?.complete === true, 'INCOMPLETE_SOURCE');
  const { id, observed_at } = snapshot;
  check(identifier(id), 'INVALID_SOURCE');
  checkObservation(observed_at);
  const { version, unit, aggregation } = model.metrics[input.metric];
  const assessment = period(input.period);
  const baseline = has(input, 'baseline_period') ? period(input.baseline_period) : undefined;
  let minimum_deviation;
  if (anomaly && grant.anomaly_minimum_deviations !== undefined) {
    const deviations = copyAnomalyMinimumDeviations(grant.anomaly_minimum_deviations, Object.keys(model.metrics));
    if (has(deviations, input.metric)) minimum_deviation = deviations[input.metric];
  }
  let population_gate;
  if (grant.population_gate !== undefined && !compare && !quality) {
    const gate = copyPopulationGate(grant.population_gate, model);
    check(grant.metrics.includes(gate.metric) && grant.dimensions.includes(gate.time_dimension), 'ACCESS_DENIED');
    const bucket = model.dimensions[gate.time_dimension].bucket;
    check(baseline && [baseline, assessment].every(period => bucketStart(period.start, bucket) &&
      bucketStart(period.end_exclusive, bucket)));
    check(budget.max_queries >= 4 && bucketDistance(baseline.start, baseline.end_exclusive, bucket) +
      bucketDistance(assessment.start, assessment.end_exclusive, bucket) <= maxAnomalyBuckets, 'LIMIT_EXCEEDED');
    population_gate = { ...gate, bucket, metric_version: model.metrics[gate.metric].version };
  }
  const request = freeze({
    goal: input.goal, dataset: model.dataset, dataset_version: model.version, metric: input.metric,
    metric_version: version, aggregation, unit, period: assessment,
    snapshot: { id, observed_at, complete: true },
    ...(baseline && { baseline_period: baseline }),
    ...(population_gate && { population_gate }),
    ...(minimum_deviation > 0 && { minimum_deviation }),
    ...family,
    ...((anomaly || quality) && calendarScope(model, input, assessment, baseline)),
    ...(input.goal === 'diagnose_change' && input.drill_down === true && { drill_down: true }),
    ...(input.goal === 'diagnose_change' && has(input, 'max_branches') && input.max_branches === 2 && { max_branches: 2 }),
    ...(input.goal === 'diagnose_change' && input.drill_down === true &&
      input.dimension_order === 'adaptive' && { dimension_order: 'adaptive' }),
    allowed_dimensions: allowed, budget, include_document_evidence: wantsDocuments,
    allow_ratio_contributions: input.goal === 'diagnose_change' && aggregation === 'ratio_of_sums' &&
      grant.allow_ratio_contributions === true,
  });
  let coverage;
  if (snapshot.coverage !== undefined) {
    try {
      coverage = period(snapshot.coverage);
    } catch {
      throw new AnalysisError('INVALID_SOURCE');
    }
  }
  resolvedRequests.set(request, planDetails(model, request, coverage));
  return request;
}

export function sessionPlan(request) {
  check(resolvedRequests.has(request));
  return resolvedRequests.get(request);
}

function checkedList(value, parse) {
  return items(value, Number.MAX_SAFE_INTEGER).map(parse);
}

function indexBy(records, key) {
  const entries = new Map(records.map(record => [record[key], record]));
  check(entries.size === records.length);
  return entries;
}

function manifestOf(input, request) {
  fields(input, ['manifest_id', 'source', 'metric', 'plan_fingerprint', 'planner_version', 'operators'],
    ['replay_unavailable', 'semantics', 'replay_of', 'result_fingerprint']);
  const { manifest_id, source, metric, plan_fingerprint, planner_version } = input;
  check(identifier(manifest_id) && sha256(plan_fingerprint) && positive(planner_version));
  const unavailable = has(input, 'replay_unavailable');
  if (unavailable) check(identifier(input.replay_unavailable));
  if (planner_version >= 9) {
    const expected = sessionPlan(request);
    check(planner_version === plannerVersion && plan_fingerprint === expected.plan_fingerprint);
    for (const key of ['source', 'metric', 'semantics', 'operators']) {
      check(has(input, key) && (input[key] === expected[key] || digest(input[key]) === digest(expected[key])));
    }
    check(has(input, 'result_fingerprint') && sha256(input.result_fingerprint));
    const replay = has(input, 'replay_of');
    if (replay) check(!unavailable && identifier(input.replay_of));
    return { manifest_id, ...expected, result_fingerprint: input.result_fingerprint,
      ...(replay && { replay_of: input.replay_of }),
      ...(unavailable && { replay_unavailable: input.replay_unavailable }) };
  }
  check(!has(input, 'semantics') && !has(input, 'result_fingerprint') && !has(input, 'replay_of'));
  fields(source, ['dataset', 'version', 'snapshot_id', 'observed_at', 'complete']);
  check(source.dataset === request.dataset && source.version === request.dataset_version &&
    source.snapshot_id === request.snapshot.id && source.observed_at === request.snapshot.observed_at &&
    source.complete === true);
  checkObservation(source.observed_at);
  fields(metric, ['metric', 'version']);
  check(metric.metric === request.metric && metric.version === request.metric_version);
  const operators = checkedList(input.operators, entry => {
    fields(entry, ['operator', 'version']);
    check(identifier(entry.operator) && positive(entry.version));
    return recordCopy(entry);
  });
  return {
    manifest_id, source: recordCopy(source), metric: recordCopy(metric), plan_fingerprint, planner_version, operators,
    ...(unavailable && { replay_unavailable: input.replay_unavailable }),
  };
}

function documentReference(input) {
  fields(input, ['run_id', 'document_id', 'document_version', 'chunk_id',
    'start_offset', 'end_offset', 'content_hash']);
  check(identifier(input.run_id) && identifier(input.document_id) && identifier(input.chunk_id));
  check(sha256(input.document_version) && sha256(input.content_hash));
  check(unsigned(input.start_offset) && unsigned(input.end_offset) && input.end_offset > input.start_offset);
  return recordCopy(input);
}

function evidenceOf(input, request, manifest, operators) {
  const common = ['evidence_id', 'kind', 'manifest_ref'];
  const query = ['query_id', 'query_fingerprint', 'operator', 'operator_version'];
  const scoped = manifest.planner_version >= 4;
  if (scoped) query.push('window', 'dimension');
  const adaptive = request.dimension_order === 'adaptive';
  fields(input, common, ['reference', ...query, ...(adaptive ? ['candidate'] : [])]);
  const documents = input.kind === 'document';
  if (documents) fields(input, [...common, 'reference']);
  else fields(input, [...common, ...query], adaptive ? ['candidate'] : []);
  check(identifier(input.evidence_id) && input.manifest_ref === manifest.manifest_id);
  if (documents) {
    check(request.include_document_evidence);
    return { ...recordCopy(input), reference: documentReference(input.reference) };
  }
  check(input.kind === 'metric' && identifier(input.query_id) && sha256(input.query_fingerprint));
  if (has(input, 'candidate')) check(adaptive && input.candidate === true);
  if (scoped) {
    check(input.window === 'baseline' || input.window === 'assessment');
    if (input.operator === 'catalog_population') {
      check(request.population_gate && request.population_gate.time_dimension === input.dimension);
    } else check(input.dimension === null || request.allowed_dimensions.includes(input.dimension) ||
      (has(request, 'time_dimension') && request.time_dimension === input.dimension));
  }
  check(identifier(input.operator) && positive(input.operator_version) &&
    operators.get(input.operator)?.version === input.operator_version);
  return recordCopy(input);
}

function checkPair(ids, evidence, dimension, operator = 'catalog_aggregate') {
  check(ids.length === 2);
  const [before, after] = ids.map(id => evidence.get(id));
  check(before.window === 'baseline' && after.window === 'assessment' && before.query_id !== after.query_id);
  check([before, after].every(item => item.kind === 'metric' && item.operator === operator &&
    item.dimension === dimension));
}

function dimensionSelectionOf(input, request) {
  fields(input, ['order', 'candidates']);
  check(input.order === 'adaptive');
  const candidates = items(input.candidates, request.allowed_dimensions.length);
  check(candidates.length > 0);
  const seen = new Set();
  return { order: 'adaptive', candidates: candidates.map(candidate => {
    fields(candidate, ['dimension', 'leading_contribution']);
    const { dimension, leading_contribution } = candidate;
    check(identifier(dimension) && request.allowed_dimensions.includes(dimension) && !seen.has(dimension));
    seen.add(dimension);
    check(decimal(leading_contribution));
    return { dimension, leading_contribution };
  }) };
}

function claimOf(input, request, evidence, remainder = false) {
  const scope = remainder ? ['dimension', 'omitted_groups'] : ['group'];
  const adaptive = request.dimension_order === 'adaptive';
  fields(input, ['claim_id', 'type', ...scope, 'delta', 'total_delta', 'contribution_share', 'unit',
    'evidence_ids', 'verification', 'causal_claim'],
  [...(request.drill_down ? ['parent_claim_id'] : []), ...(adaptive ? ['dimension_selection'] : [])]);
  if (has(input, 'parent_claim_id')) check(identifier(input.parent_claim_id));
  const additive = request.aggregation === 'count' || request.aggregation === 'sum';
  check(identifier(input.claim_id) && input.verification === 'reconciled' && input.causal_claim === false);
  check((additive && input.type === 'additive_contribution') ||
    (request.allow_ratio_contributions && input.type === 'ratio_contribution'));
  check(input.unit === request.unit && decimal(input.delta) && decimal(input.total_delta));
  check(input.contribution_share === null || Number.isFinite(input.contribution_share));
  const evidence_ids = names(input.evidence_ids, [...evidence.keys()]);
  check(evidence_ids.some(id => evidence.get(id).kind === 'metric'));
  const selection = has(input, 'dimension_selection')
    ? dimensionSelectionOf(input.dimension_selection, request) : undefined;
  if (remainder) {
    check(request.allowed_dimensions.includes(input.dimension) && positive(input.omitted_groups) &&
      input.omitted_groups + request.budget.top_k <= 10_000);
    if (adaptive) check(selection !== undefined);
    const copy = { ...recordCopy(input), evidence_ids };
    if (selection !== undefined) copy.dimension_selection = selection;
    return copy;
  }
  fields(input.group, [], request.allowed_dimensions);
  const group = Object.fromEntries(Object.getOwnPropertyNames(input.group).map(key => {
    const value = input.group[key];
    check(value === null || value === '' || identifier(value));
    return [key, value];
  }));
  if (adaptive) {
    if (Object.keys(group).length === 0) check(selection === undefined);
    else check(selection !== undefined);
  }
  const copy = { ...recordCopy(input), group, evidence_ids };
  if (selection !== undefined) copy.dimension_selection = selection;
  return copy;
}

function checkContributionCells(cells, omitted, dimension, parent, nested, topK, units, ratio, evidence) {
  const magnitude = value => value < 0n ? -value : value;
  const target = units(parent.delta);
  const noShare = !nested && parent.contribution_share === null;
  check(cells.length <= topK && new Set(cells.map(cell => cell.group[dimension])).size === cells.length);
  if (nested) {
    check(cells.every(cell => Object.keys(parent.group).every(key => cell.group[key] === parent.group[key])));
  }
  // Ratio ranking uses unrounded contributions. Their displayed
  // magnitudes can differ by a quantum because of residual balancing.
  for (let i = 1; i < cells.length; i++) {
    const prior = cells[i - 1];
    const next = cells[i];
    const left = magnitude(units(prior.delta));
    const right = magnitude(units(next.delta));
    if (ratio) {
      check(right <= left + 1n);
      if (!noShare) check(Math.abs(next.contribution_share) <= Math.abs(prior.contribution_share));
    } else {
      check(left > right || (left === right && compareKeys(prior.group[dimension], next.group[dimension]) < 0));
    }
  }
  if (omitted) {
    check(cells.length === topK);
    const maximum = magnitude(units(cells.at(-1).delta)) + (ratio ? 1n : 0n);
    check(magnitude(units(omitted.delta)) <= maximum * BigInt(omitted.omitted_groups));
  }
  const ids = cells[0].evidence_ids;
  check(ids.length === parent.evidence_ids.length + 2 && parent.evidence_ids.every((id, index) => id === ids[index]));
  checkPair(ids.slice(-2), evidence, dimension);
  let sum = 0n;
  for (const cell of omitted ? [...cells, omitted] : cells) {
    check(cell.parent_claim_id === (nested ? parent.claim_id : undefined));
    check(cell.total_delta === parent.delta && cell.evidence_ids.length === ids.length &&
      ids.every((id, index) => id === cell.evidence_ids[index]));
    const value = units(cell.delta);
    sum += value;
    check((cell.contribution_share === null) === noShare);
    if (!ratio && !noShare) check(cell.contribution_share === Number(value) / Number(target));
  }
  check(sum === target);
  return ids;
}

// Reconstruct the bounded breadth-first schedule from the published ranks.
// A sibling may share its ancestor evidence, but must have its own pair.
function checkBranchedBreakdowns(total, groups, remainders, request, evidence, depth, outcome, warnings, units, ratio) {
  const metrics = [...evidence.values()].filter(item => item.operator === 'catalog_aggregate');
  check(metrics.length >= 2 && metrics.length % 2 === 0);
  check(total.evidence_ids.every((id, index) => id === metrics[index].evidence_id));
  check(!warnings.includes('INDEPENDENT_DIMENSION_BREAKDOWNS') && !warnings.includes('LEADER_BELOW_DISPLAY_PRECISION'));
  const limits = ['DEPTH_LIMIT', 'QUERY_BUDGET_LIMIT', 'DIMENSION_CELL_LIMIT',
    'MISSING_DIMENSION_VALUES', 'UNDEFINED_RATIO_DIMENSION'];
  const partial = outcome === 'partial';
  check(partial === limits.some(code => warnings.includes(code)));

  const { max_depth, top_k } = request.budget;
  let frontier = [total];
  let metricOffset = 2;
  let groupOffset = 0;
  let remainderOffset = 0;
  let observedDepth = request.population_gate ? 1 : 0;
  let interruptedLevel;
  let stopped = false;
  levels: for (const [level, dimension] of request.allowed_dimensions.entries()) {
    if (!frontier.length) {
      stopped = true;
      break;
    }
    const next = [];
    for (const parent of frontier) {
      check(level === 0 || units(parent.delta) !== 0n);
      if (metricOffset === metrics.length) {
        interruptedLevel = level;
        check(!warnings.includes('MISSING_DIMENSION_VALUES') && !warnings.includes('UNDEFINED_RATIO_DIMENSION'));
        break levels;
      }
      check(level < max_depth);
      const pair = metrics.slice(metricOffset, metricOffset + 2).map(item => item.evidence_id);
      checkPair(pair, evidence, dimension);
      metricOffset += 2;
      observedDepth = Math.max(observedDepth, level + 1);

      const parentId = level ? parent.claim_id : undefined;
      const first = groupOffset;
      while (groupOffset < groups.length && groups[groupOffset].parent_claim_id === parentId &&
        Object.keys(groups[groupOffset].group).length === level + 1) {
        check(has(groups[groupOffset].group, dimension));
        groupOffset++;
      }
      const cells = groups.slice(first, groupOffset);
      const remainder = remainders[remainderOffset];
      const omitted = remainder?.parent_claim_id === parentId && remainder?.dimension === dimension ? remainder : undefined;
      if (omitted) remainderOffset++;
      if (!cells.length) {
        check(!omitted);
        if (partial) {
          check(['DIMENSION_CELL_LIMIT', 'MISSING_DIMENSION_VALUES', 'UNDEFINED_RATIO_DIMENSION']
            .some(code => warnings.includes(code)));
          interruptedLevel = level;
          break levels;
        }
        // An empty root breakdown is valid for an empty additive population.
        check(level === 0 && units(total.delta) === 0n);
        continue;
      }
      const ids = checkContributionCells(cells, omitted, dimension, parent, level > 0,
        top_k, units, ratio, evidence);
      check(pair.every((id, index) => id === ids[ids.length - 2 + index]));
      const eligible = cells.filter(cell => units(cell.delta) !== 0n);
      next.push(...eligible.slice(0, level === 0 ? request.max_branches : 1));
    }
    frontier = next;
  }
  check(metricOffset === metrics.length && groupOffset === groups.length && remainderOffset === remainders.length);
  check(partial === (interruptedLevel !== undefined));
  check(warnings.includes('NO_DISPLAYED_CONTRIBUTION') === stopped);
  if (partial) {
    // A failed owner read may have charged a query and entered the next
    // depth without returning a complete pair. An unstarted pair does not.
    check(depth >= observedDepth && depth <= Math.max(observedDepth, Math.min(interruptedLevel + 1, max_depth)));
    if (warnings.includes('DEPTH_LIMIT')) check(interruptedLevel === max_depth);
  } else check(depth === observedDepth);
}

// Reconstruct the adaptive schedule from published levels and candidate
// evidence. Each completed level publishes one pair per remaining dimension.
function checkAdaptiveBreakdowns(total, groups, remainders, request, evidence, depth, outcome, warnings, units, ratio) {
  check(warnings.includes('ADAPTIVE_SELECTION'));
  check(!warnings.includes('INDEPENDENT_DIMENSION_BREAKDOWNS'));
  const limits = ['DEPTH_LIMIT', 'QUERY_BUDGET_LIMIT', 'DIMENSION_CELL_LIMIT',
    'MISSING_DIMENSION_VALUES', 'UNDEFINED_RATIO_DIMENSION'];
  const partial = outcome === 'partial';
  check(partial === limits.some(code => warnings.includes(code)));
  const metrics = [...evidence.values()].filter(item => item.operator === 'catalog_aggregate');
  check(metrics.length >= 2 && metrics.length % 2 === 0);
  check(total.evidence_ids.every((id, index) => id === metrics[index].evidence_id));
  const dimensions = request.allowed_dimensions;
  const { max_depth, top_k } = request.budget;
  const levels = [];
  for (let offset = 0; offset < groups.length;) {
    const first = offset;
    const level = Object.keys(groups[offset].group).length;
    check(level === levels.length + 1 && level <= max_depth);
    const parentId = level === 1 ? undefined : levels[level - 2][0].claim_id;
    while (offset < groups.length && Object.keys(groups[offset].group).length === level) {
      check(groups[offset].parent_claim_id === parentId);
      offset++;
    }
    levels.push(groups.slice(first, offset));
  }
  check(levels.length <= dimensions.length);
  const magnitudeOf = text => {
    const value = units(text);
    return value < 0n ? -value : value;
  };
  let metricOffset = 2;
  let remainderOffset = 0;
  let observedDepth = request.population_gate ? 1 : 0;
  const path = [];
  for (const [level, cells] of levels.entries()) {
    const remaining = dimensions.filter(dimension => !path.includes(dimension));
    check(remaining.length > 0 && cells.length <= top_k);
    const selection = cells[0].dimension_selection;
    check(selection !== undefined);
    const selectionDigest = digest(selection);
    check(cells.every(cell => cell.dimension_selection !== undefined &&
      digest(cell.dimension_selection) === selectionDigest));
    const newKeys = Object.keys(cells[0].group).filter(key => !path.includes(key));
    check(newKeys.length === 1);
    const dimension = newKeys[0];
    check(remaining.includes(dimension));
    for (const cell of cells) {
      check(Object.keys(cell.group).length === level + 1 && Object.hasOwn(cell.group, dimension) &&
        path.every(key => Object.hasOwn(cell.group, key)));
    }
    check(selection.candidates.length === remaining.length);
    const byDimension = new Map(selection.candidates.map(candidate => [candidate.dimension, candidate]));
    check(byDimension.size === selection.candidates.length &&
      remaining.every(name => byDimension.has(name)));
    const chosen = byDimension.get(dimension);
    check(chosen.leading_contribution === cells[0].delta);
    let maximum = 0n;
    for (const name of remaining) maximum = maximum > magnitudeOf(byDimension.get(name).leading_contribution)
      ? maximum : magnitudeOf(byDimension.get(name).leading_contribution);
    if (ratio) {
      // Display balancing can move the rounded leader by up to one quantum.
      check(magnitudeOf(chosen.leading_contribution) + 4n >= maximum);
    } else {
      let expected;
      let best = -1n;
      for (const name of remaining) {
        const value = magnitudeOf(byDimension.get(name).leading_contribution);
        if (value > best) { best = value; expected = name; }
      }
      check(expected === dimension);
    }
    let chosenPair;
    for (const candidate of remaining) {
      check(metricOffset + 2 <= metrics.length);
      const entries = metrics.slice(metricOffset, metricOffset + 2);
      check(entries.every(entry => entry.dimension === candidate));
      checkPair(entries.map(entry => entry.evidence_id), evidence, candidate);
      if (candidate === dimension) {
        check(entries.every(entry => !has(entry, 'candidate')));
        chosenPair = entries.map(entry => entry.evidence_id);
      } else check(entries.every(entry => entry.candidate === true));
      metricOffset += 2;
    }
    observedDepth = Math.max(observedDepth, level + 1);
    const parent = level === 0 ? total : levels[level - 1][0];
    const parentId = level === 0 ? undefined : parent.claim_id;
    check(level === 0 || units(parent.delta) !== 0n);
    const firstRemainder = remainders[remainderOffset];
    let omitted;
    if (firstRemainder && firstRemainder.parent_claim_id === parentId) {
      check(firstRemainder.dimension === dimension && digest(firstRemainder.dimension_selection) === selectionDigest);
      omitted = firstRemainder;
      remainderOffset++;
    }
    const ids = checkContributionCells(cells, omitted, dimension, parent, level > 0,
      top_k, units, ratio, evidence);
    check(ids.length === parent.evidence_ids.length + 2 &&
      chosenPair.every((id, index) => id === ids[parent.evidence_ids.length + index]));
    path.push(dimension);
  }
  const remainingAfter = dimensions.filter(dimension => !path.includes(dimension));
  const trailing = metrics.slice(metricOffset);
  check(trailing.length % 2 === 0);
  const trailingPairs = trailing.length / 2;
  if (trailingPairs) {
    check(path.length < dimensions.length && remainingAfter.length > 0 && trailingPairs <= remainingAfter.length);
    if (!partial) check(trailingPairs === remainingAfter.length);
    for (let i = 0; i < trailingPairs; i++) {
      const entries = trailing.slice(2 * i, 2 * i + 2);
      const dimension = remainingAfter[i];
      check(entries.every(entry => entry.dimension === dimension));
      checkPair(entries.map(entry => entry.evidence_id), evidence, dimension);
      const marked = entries.every(entry => entry.candidate === true);
      const plain = entries.every(entry => !has(entry, 'candidate'));
      if (partial) check(marked);
      else check(i === 0 ? plain : marked);
    }
    observedDepth = Math.max(observedDepth, path.length + 1);
  }
  check(remainderOffset === remainders.length);
  const tiny = warnings.includes('LEADER_BELOW_DISPLAY_PRECISION');
  if (tiny) check(ratio && path.length > 0 && !warnings.includes('NO_DISPLAYED_CONTRIBUTION'));
  const stopped = tiny || warnings.includes('NO_DISPLAYED_CONTRIBUTION');
  check(!(partial && stopped));
  if (!partial) {
    check(depth === observedDepth);
    check(stopped === (path.length < dimensions.length));
    if (stopped) {
      if (path.length) check(units(levels[path.length - 1][0].delta) === 0n);
      else check(units(total.delta) === 0n);
    } else {
      check(path.length === dimensions.length && trailingPairs === 0);
    }
  } else {
    check(path.length < dimensions.length);
    check(depth >= observedDepth && depth <= Math.max(observedDepth, Math.min(path.length + 1, max_depth)));
    if (warnings.includes('DEPTH_LIMIT')) check(path.length === max_depth);
  }
}

// Every level adds back to its published parent at display precision.
// A real NULL or a category named "Other" remains a normal key.
function checkBreakdowns(claims, remainders, request, evidence, depth, outcome, warnings) {
  const [total, ...groups] = claims;
  check(total && !has(total, 'parent_claim_id') && !Object.keys(total.group).length && total.delta === total.total_delta);
  checkPair(total.evidence_ids, evidence, null);
  const scale = total.delta.split('.')[1]?.length ?? 0;
  const units = amount => {
    check((amount.split('.')[1]?.length ?? 0) === scale);
    return BigInt(amount.replace('.', ''));
  };
  const ratio = request.aggregation === 'ratio_of_sums';
  check(total.contribution_share === 1 || (total.contribution_share === null && units(total.delta) === 0n));
  if (!ratio && units(total.delta) === 0n) check(total.contribution_share === null);
  if (request.dimension_order === 'adaptive') {
    return checkAdaptiveBreakdowns(total, groups, remainders, request, evidence, depth, outcome, warnings, units, ratio);
  }
  check(!warnings.includes('ADAPTIVE_SELECTION'));
  if (has(request, 'max_branches') && request.max_branches === 2) {
    return checkBranchedBreakdowns(total, groups, remainders, request, evidence, depth, outcome, warnings, units, ratio);
  }
  const dimensions = request.allowed_dimensions;
  const byDimension = new Map();
  let lastLevel = 0;
  for (const claim of groups) {
    const keys = Object.keys(claim.group);
    const level = keys.length;
    check(level >= 1 && level <= depth);
    if (request.drill_down) {
      check(level === lastLevel || level === lastLevel + 1);
      check(dimensions.slice(0, level).every(key => has(claim.group, key)));
      lastLevel = level;
    } else check(level === 1);
    const dimension = request.drill_down ? dimensions[level - 1] : keys[0];
    if (!byDimension.has(dimension)) byDimension.set(dimension, []);
    byDimension.get(dimension).push(claim);
  }
  const rest = indexBy(remainders, 'dimension');
  for (const dimension of rest.keys()) check(byDimension.has(dimension));
  for (const [dimension, cells] of byDimension) {
    const index = dimensions.indexOf(dimension);
    const nested = request.drill_down && index > 0;
    const parent = nested ? byDimension.get(dimensions[index - 1])?.[0] : total;
    check(parent && (!nested || units(parent.delta) !== 0n));
    checkContributionCells(cells, rest.get(dimension), dimension, parent, nested,
      request.budget.top_k, units, ratio, evidence);
  }
  if (request.drill_down) {
    check(!warnings.includes('INDEPENDENT_DIMENSION_BREAKDOWNS'));
    const metrics = [...evidence.values()].filter(item => item.operator === 'catalog_aggregate');
    // Only complete pairs enter the evidence list. A failed pair can
    // consume one more depth level and a fallback can cost extra reads.
    const pairs = metrics.length / 2 - 1;
    check(Number.isInteger(pairs) && pairs <= dimensions.length && pairs >= lastLevel &&
      depth >= pairs && depth <= Math.max(request.population_gate ? 1 : 0, Math.min(pairs + 1, dimensions.length)));
    for (let level = 0; level < pairs; level++) {
      const ids = metrics.filter(item => item.dimension === dimensions[level]).map(item => item.evidence_id);
      checkPair(ids, evidence, dimensions[level]);
    }
    const tiny = warnings.includes('LEADER_BELOW_DISPLAY_PRECISION');
    if (tiny) check(ratio && lastLevel > 0 && !warnings.includes('NO_DISPLAYED_CONTRIBUTION'));
    const stopped = tiny || warnings.includes('NO_DISPLAYED_CONTRIBUTION');
    const limited = warnings.some(code => ['DEPTH_LIMIT', 'QUERY_BUDGET_LIMIT', 'DIMENSION_CELL_LIMIT',
      'MISSING_DIMENSION_VALUES', 'UNDEFINED_RATIO_DIMENSION'].includes(code));
    check((outcome === 'partial') === limited);
    if (!limited) {
      check(depth === Math.max(pairs, request.population_gate ? 1 : 0) &&
        (pairs === lastLevel || (pairs === 1 && lastLevel === 0 && units(total.delta) === 0n)));
      check(stopped === (pairs < dimensions.length));
      if (stopped) check(pairs > 0 && (!lastLevel || units(byDimension.get(dimensions[lastLevel - 1])[0].delta) === 0n));
    } else {
      check(!stopped && lastLevel < dimensions.length && depth <= lastLevel + 1);
      if (warnings.includes('DEPTH_LIMIT')) check(lastLevel === request.budget.max_depth);
    }
  }
}

function phaseBuckets(length, seasonLength, offset) {
  return Math.ceil((length - offset) / seasonLength);
}

function maxAssessedSlots(baseline, assessment, season, available) {
  // Use the largest phase capacities as an upper bound while missing positions are unknown.
  const capacity = Array.from({ length: season }, (_, phase) => {
    if (phaseBuckets(baseline, season, phase) < 5) return 0;
    const offset = (phase + season - baseline % season) % season;
    return phaseBuckets(assessment, season, offset);
  });
  capacity.sort((a, b) => b - a);
  return capacity.slice(0, Math.floor(available / 5)).reduce((total, count) => total + count, 0);
}

function anomalySeriesOf(input, request, evidence, scoped, scoringStopped) {
  fields(input, ['time_dimension', 'bucket', 'season_length', 'baseline_buckets', 'baseline_missing',
    'assessment_buckets', 'assessment_missing', 'assessed', 'anomalies', 'changes', 'evidence_ids',
    ...(scoped ? ['method'] : [])], ['trend']);
  const { time_dimension, bucket, season_length, baseline_buckets, baseline_missing,
    assessment_buckets, assessment_missing, assessed } = input;
  check(time_dimension === request.time_dimension && bucket === request.bucket && season_length === request.season_length);
  const { period: { start, end_exclusive }, baseline_period: baseline, budget } = request;
  check(baseline_buckets === bucketDistance(baseline.start, start, bucket) &&
    assessment_buckets === bucketDistance(start, end_exclusive, bucket));
  check(unsigned(baseline_missing) && baseline_missing <= baseline_buckets &&
    unsigned(assessment_missing) && assessment_missing <= assessment_buckets &&
    unsigned(assessed) && assessed <= assessment_buckets - assessment_missing);
  const available = baseline_buckets - baseline_missing;
  if (!scoped && assessed) check(assessed <= maxAssessedSlots(baseline_buckets, assessment_buckets, season_length, available));
  const inAssessment = day => bucketStart(day, bucket) && day >= start && day < end_exclusive;
  const validDirection = direction => direction === 'up' || direction === 'down';
  const reportedPhases = new Map();
  let reportedSamples = 0;

  const anomalies = items(input.anomalies, budget.top_k).map(anomaly => {
    fields(anomaly, ['period', 'observed', 'direction', 'score', 'phase_samples', 'baseline_median', 'baseline_mad']);
    const { period, observed, direction, score, phase_samples, baseline_median, baseline_mad } = anomaly;
    check(inAssessment(period) && decimal(observed) && validDirection(direction));
    const offset = bucketDistance(start, period, bucket);
    const phase = (baseline_buckets + offset) % season_length;
    const phaseCapacity = phaseBuckets(baseline_buckets, season_length, phase);
    check(positive(phase_samples) && phase_samples >= 5 && phase_samples <= Math.min(available, phaseCapacity));
    check(Number.isFinite(baseline_median) && Number.isFinite(baseline_mad) && baseline_mad >= 0);
    const value = Number(observed);
    check(Number.isFinite(value) && (direction === 'up' ? value > baseline_median : value < baseline_median));
    check(baseline_mad === 0 ? score === null : Number.isFinite(score) && (direction === 'up' ? score > 0 : score < 0));
    const previous = reportedPhases.get(phase);
    if (previous) {
      check(previous.phase_samples === phase_samples && previous.baseline_median === baseline_median &&
        previous.baseline_mad === baseline_mad);
    } else {
      reportedPhases.set(phase, anomaly);
      reportedSamples += phase_samples;
      check(reportedSamples <= available);
    }
    return recordCopy(anomaly);
  });
  indexBy(anomalies, 'period');

  const changes = items(input.changes, budget.top_k).map(change => {
    fields(change, ['start', 'confirmed_at', 'direction']);
    check(inAssessment(change.start) && inAssessment(change.confirmed_at) && change.start < change.confirmed_at &&
      validDirection(change.direction));
    return recordCopy(change);
  });
  indexBy(changes, 'start');
  check(anomalies.length <= assessed && changes.length <= assessed);
  const method = scoped && validateSeasonalMadMethod(input.method, {
    season_length, baseline_buckets, baseline_missing, assessment_buckets, assessment_missing,
    assessed, anomalies, changes,
  }, day => bucketDistance(start, day, bucket), { scoringStopped, minimum_deviation: request.minimum_deviation });

  let trend;
  if (has(input, 'trend')) {
    fields(input.trend, ['method', 'slope_per_bucket', 'direction', 'observations', 'pairs', 'phases',
      'phase_observations', 'first_period', 'last_period']);
    const { slope_per_bucket, direction, observations, pairs, phases, first_period, last_period } = input.trend;
    check(input.trend.method === 'seasonal_theil_sen' && phases === season_length && available >= 5 * phases);
    check(Number.isFinite(slope_per_bucket) &&
      direction === (slope_per_bucket > 0 ? 'up' : slope_per_bucket < 0 ? 'down' : 'flat'));
    check(inAssessment(first_period) && inAssessment(last_period) && first_period < last_period);
    check(observations === assessed && observations === assessment_buckets - assessment_missing);
    const first = bucketDistance(start, first_period, bucket);
    const span = bucketDistance(first_period, last_period, bucket) + 1;
    const phase_observations = items(input.trend.phase_observations, phases);
    check(phase_observations.length === phases);
    let samples = 0;
    let pairCount = 0;
    for (const [phase, n] of phase_observations.entries()) {
      const offset = (phase + phases - (baseline_buckets + first) % phases) % phases;
      check(positive(n) && n >= 5 && n <= phaseBuckets(span, phases, offset));
      if (method) check(n === method.phases[phase].assessment_samples &&
        method.phases[phase].baseline_samples >= method.minimum_samples);
      samples += n;
      pairCount += n * (n - 1) / 2;
    }
    check(samples === observations && pairCount === pairs);
    check(anomalies.every(item => item.period >= first_period && item.period <= last_period) &&
      changes.every(item => item.start >= first_period && item.confirmed_at <= last_period));
    trend = { ...recordCopy(input.trend), phase_observations };
  }
  const evidence_ids = names(input.evidence_ids, [...evidence.keys()]);
  check(evidence_ids.length === 2 && evidence_ids.every(id => evidence.get(id).kind === 'metric'));
  check(evidence.get(evidence_ids[0]).query_id !== evidence.get(evidence_ids[1]).query_id);
  return { time_dimension, bucket, season_length, baseline_buckets, baseline_missing,
    assessment_buckets, assessment_missing, assessed, anomalies, changes, evidence_ids,
    ...(method && { method }), ...(trend && { trend }) };
}

function usageOf(input) {
  fields(input, ['queries', 'elapsed_ms', 'depth']);
  check(unsigned(input.queries) && unsigned(input.depth) && Number.isFinite(input.elapsed_ms) && input.elapsed_ms >= 0);
  return recordCopy(input);
}

export function gcd(a, b) {
  while (b) [a, b] = [b, a % b];
  return a;
}

function qualityOf(input, request, evidence, outcome) {
  fields(input, ['time_dimension', 'bucket', 'baseline', 'assessment', 'evidence_ids', 'dimensions']);
  const { time_dimension, bucket } = input;
  check(time_dimension === request.time_dimension && bucket === request.bucket && request.aggregation === 'count');
  const used = new Set();
  function pair(input, dimension, operator) {
    const ids = names(input, [...evidence.keys()]);
    checkPair(ids, evidence, dimension, operator);
    for (const id of ids) {
      const entry = evidence.get(id);
      check(!used.has(entry.query_id));
      used.add(entry.query_id);
    }
    return ids;
  }
  function count(text) {
    check(typeof text === 'string' && /^(0|[1-9]\d{0,38})$/.test(text));
    return BigInt(text);
  }
  function window(input, period) {
    fields(input, ['buckets', 'missing_buckets', 'row_count']);
    const { buckets, missing_buckets, row_count } = input;
    check(buckets === bucketDistance(period.start, period.end_exclusive, bucket));
    check(unsigned(missing_buckets) && missing_buckets <= buckets);
    const rows = count(row_count);
    const present = BigInt(buckets - missing_buckets);
    check(rows >= present && rows <= present * 9223372036854775807n);
    return recordCopy(input);
  }
  function profile(input, population) {
    fields(input, ['row_count', 'missing', 'distinct']);
    check(input.row_count === population.row_count);
    const present = count(input.row_count) - count(input.missing);
    const distinct = count(input.distinct);
    check(distinct <= present && (distinct === 0n) === (present === 0n));
    return recordCopy(input);
  }
  const baseline = window(input.baseline, request.baseline_period);
  const assessment = window(input.assessment, request.period);
  const evidence_ids = pair(input.evidence_ids, time_dimension, 'catalog_aggregate');
  const empty = baseline.row_count === '0' || assessment.row_count === '0';
  const dimensions = items(input.dimensions, empty ? 0 : request.allowed_dimensions.length).map(item => {
    fields(item, ['dimension', 'baseline', 'assessment', 'distribution_shift', 'evidence_ids']);
    check(request.allowed_dimensions.includes(item.dimension));
    fields(item.distribution_shift, ['method', 'numerator', 'denominator']);
    const { method, numerator, denominator } = item.distribution_shift;
    const n = count(numerator);
    const d = count(denominator);
    check(method === 'total_variation' && d > 0n && n <= d && gcd(n, d) === 1n);
    const left = profile(item.baseline, baseline);
    const right = profile(item.assessment, assessment);
    const a = count(left.row_count);
    const b = count(right.row_count);
    // Every probability lies on the grid 1 / lcm(a,b). The NULL category
    // alone bounds how close the two complete distributions can be.
    check((a * b / gcd(a, b)) % d === 0n);
    const missingDelta = count(left.missing) * b - count(right.missing) * a;
    check((missingDelta < 0n ? -missingDelta : missingDelta) * d <= n * a * b);
    return { dimension: item.dimension, baseline: left, assessment: right,
      distribution_shift: { method, numerator, denominator },
      evidence_ids: pair(item.evidence_ids, item.dimension, 'catalog_profile') };
  });
  indexBy(dimensions, 'dimension');
  check(used.size === evidence.size);
  check(outcome === (empty ? 'insufficient_data' :
    dimensions.length === request.allowed_dimensions.length ? 'verified' : 'partial'));
  return { time_dimension, bucket, baseline, assessment, evidence_ids, dimensions };
}

function sessionOf(input, request) {
  const common = ['session_id', 'status', 'budget_usage'];
  fields(input, common, ['result', 'error']);
  const { session_id, status } = input;
  check(identifier(session_id));
  const budget_usage = usageOf(input.budget_usage);
  const state = { schema_version: 1, session_id, request, status, budget_usage };
  if (['queued', 'running', 'verifying'].includes(status)) {
    check(!has(input, 'result') && !has(input, 'error'));
    return state;
  }
  if (status === 'failed' || status === 'cancelled') {
    check(!has(input, 'result') && has(input, 'error'));
    check(status === 'cancelled' ? input.error === 'CANCELLED' : isAnalysisSessionFailure(input.error));
    return { ...state, error: input.error };
  }
  check((status === 'completed' || status === 'partial') && has(input, 'result') && !has(input, 'error'));
  const { result } = input;
  const anomaly = request.goal === 'discover_anomaly';
  const profiling = request.goal === 'profile_quality';
  const diagnosis = request.goal === 'diagnose_change';
  const compare = request.goal === 'compare_groups';
  fields(result, ['outcome', 'manifest', 'claims', 'evidence', 'warnings'],
    ['claim_graph', anomaly ? 'series' : profiling ? 'quality' : compare ? 'comparison' : 'remainders',
      ...(request.population_gate ? ['population'] : [])]);
  check(result.outcome === 'insufficient_data' || result.outcome === (status === 'completed' ? 'verified' : 'partial'));
  const { queries, elapsed_ms, depth } = budget_usage;
  check(queries <= request.budget.max_queries && elapsed_ms <= request.budget.timeout_ms && depth <= request.budget.max_depth);
  const manifest = manifestOf(result.manifest, request);
  const operatorIndex = indexBy(manifest.operators, 'operator');
  const branched = has(request, 'max_branches') && request.max_branches === 2;
  if (request.drill_down) {
    check(manifest.planner_version >= (branched ? 9 : 5) &&
      operatorIndex.get('ranked_drill_down')?.version === (branched ? 2 : 1));
  } else check(!operatorIndex.has('ranked_drill_down'));
  const evidence = checkedList(result.evidence, entry => evidenceOf(entry, request, manifest, operatorIndex));
  const evidenceIndex = indexBy(evidence, 'evidence_id');
  if (manifest.planner_version >= 4) {
    const metrics = evidence.filter(entry => entry.kind === 'metric');
    check(metrics.length <= queries);
    if (branched) check(metrics.every(entry => entry.operator === 'catalog_aggregate' ||
      (request.population_gate && entry.operator === 'catalog_population')));
    indexBy(metrics, 'query_id');
  }
  const dimensions = request.allowed_dimensions.length;
  const breakdowns = branched ? Math.max(0, 2 * dimensions - 1) : dimensions;
  const claims = items(result.claims, diagnosis ? 1 + breakdowns * request.budget.top_k : 0)
    .map(entry => claimOf(entry, request, evidenceIndex));
  const remainders = has(result, 'remainders') ? items(result.remainders, breakdowns)
    .map(entry => claimOf(entry, request, evidenceIndex, true)) : [];
  indexBy([...claims, ...remainders], 'claim_id');
  const insufficient = result.outcome === 'insufficient_data';
  check(!insufficient || (claims.length === 0 && !has(result, 'remainders')));
  if (!diagnosis && insufficient) check(status === 'completed');
  let quality;
  if (has(result, 'quality')) {
    check(queries >= evidence.length && operatorIndex.get('total_variation')?.version === 1);
    quality = qualityOf(result.quality, request, evidenceIndex, result.outcome);
  } else if (profiling) {
    check(insufficient && queries === 0 && evidence.length === 0);
  }
  const warnings = checkedList(result.warnings, warning => {
    check(identifier(warning));
    return warning;
  });
  let population;
  if (request.population_gate) {
    check(manifest.planner_version >= 8 && operatorIndex.get('catalog_population')?.version === 1);
    if (has(result, 'population')) {
      const checked = validatePopulation(result.population, request, evidenceIndex);
      population = checked.population;
      check(depth >= 1 && population.evidence_ids.every((id, i) => id === evidence[i].evidence_id));
      check(!evidence.slice(2).some(entry => entry.operator === 'catalog_population'));
      check(checked.passed !== warnings.includes('INSUFFICIENT_POPULATION'));
      const covered = !warnings.some(code => ['COVERAGE_UNKNOWN', 'OUTSIDE_COVERAGE',
        'SNAPSHOT_BEFORE_ASSESSMENT_END'].includes(code));
      if (!checked.passed || !covered) {
        check(insufficient && status === 'completed' && evidence.length === 2 && !has(result, 'series'));
      }
    } else check(insufficient && queries === 0 && !evidence.length);
  } else check(!operatorIndex.has('catalog_population'));
  let comparison;
  if (compare) {
    check(manifest.planner_version >= 7 && operatorIndex.get('welch_t')?.version === 1 && status === 'completed');
    check(evidence.length <= 1 && depth === (evidence.length ? 2 : 0));
    if (evidence.length) {
      const [entry] = evidence;
      check(entry.operator === 'catalog_aggregate' && entry.dimension === request.group_dimension &&
        entry.window === 'assessment' && queries >= 1);
    } else check(queries === 0);
    check(has(result, 'comparison') === !insufficient);
    if (!insufficient) {
      comparison = validateComparison(result.comparison, request, evidenceIndex);
      check(comparison.warnings.every(code => warnings.includes(code)));
    }
  }
  let series;
  if (has(result, 'series')) {
    check(queries >= 2);
    const scoped = manifest.planner_version >= 6;
    const stopped = warnings.some(code => ['UNSAFE_SERIES_VALUE', 'OUTSIDE_COVERAGE', 'COVERAGE_UNKNOWN'].includes(code));
    series = anomalySeriesOf(result.series, request, evidenceIndex, scoped, stopped);
    if (scoped) check(operatorIndex.get(series.method.name)?.version === series.method.version);
    if (manifest.planner_version >= 4) checkPair(series.evidence_ids, evidenceIndex, request.time_dimension);
    if (series.trend) check(operatorIndex.get('seasonal_theil_sen')?.version === 1);
    const outcome = series.assessed === 0 ? 'insufficient_data'
      : series.assessed === series.assessment_buckets ? 'verified' : 'partial';
    check(result.outcome === outcome);
  } else if (anomaly) {
    check(insufficient && (population ? evidence.length === 2 : queries === 0 && evidence.length === 0));
  }
  if (anomaly) verifyAnomalyResult(request, series, warnings, manifest.planner_version >= 9);
  if (diagnosis && !insufficient && (manifest.planner_version >= 4 || has(result, 'remainders'))) {
    check((remainders.length > 0) === warnings.includes('TOP_K_TRUNCATED'));
    checkBreakdowns(claims, remainders, request, evidenceIndex, depth, result.outcome, warnings);
  }
  const verified = { outcome: result.outcome, manifest, claims, evidence, warnings,
    ...(series && { series }), ...(quality && { quality }), ...(comparison && { comparison }),
    ...(population && { population }), ...(remainders.length && { remainders }) };
  if (manifest.planner_version >= 9) {
    check(manifest.manifest_id === session_id + ':manifest' && manifest.replay_of !== session_id);
    const graph = claimGraph(verified);
    const nodes = items(result.claim_graph, graph.length);
    check(nodes.length === graph.length);
    for (const [i, expected] of graph.entries()) {
      const node = nodes[i];
      fields(node, Object.keys(expected));
      check(node.claim_id === expected.claim_id && node.path === expected.path &&
        node.operator === expected.operator && operatorIndex.has(node.operator) &&
        node.parent_claim_id === expected.parent_claim_id);
      const indices = items(node.evidence_indices, evidence.length);
      check(indices.length === expected.evidence_indices.length &&
        indices.every((index, j) => index === expected.evidence_indices[j]));
    }
    verified.claim_graph = graph;
    check(manifest.result_fingerprint === resultFingerprint(request, verified));
  } else check(!has(result, 'claim_graph'));
  verifyAnalysisDraft(request, verified);
  return { ...state, result: verified };
}

/** Check the shape of a session record built from a resolved request and already verified evidence. */
export function validateAnalysisSession(input, request) {
  try {
    check(resolvedRequests.has(request));
    return freeze(sessionOf(input, request));
  } catch (error) {
    if (error instanceof AnalysisError) throw new AnalysisError('INVALID_RESULT');
    throw error;
  }
}
