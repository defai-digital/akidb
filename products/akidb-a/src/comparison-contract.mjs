// Licensed under the Apache License, Version 2.0.

import { validLiteral } from './catalog.mjs';
import { AnalysisError, check, fields, identifier, items, positive } from './contract.mjs';
import { welchInference } from './statistics.mjs';

export function groupNames(input) {
  const groups = items(input, 5, 'LIMIT_EXCEEDED');
  check(groups.length >= 2 && groups.every(identifier) && new Set(groups).size === groups.length);
  return groups;
}

// Only a host can attest independent sampling and declare the full family.
export function copyComparisonDesign(input, model) {
  try {
    fields(input, ['design', 'version', 'metric', 'group_dimension', 'unit_dimension', 'groups', 'minimum_units']);
    const { design, version, metric, group_dimension, unit_dimension, minimum_units } = input;
    check(design === 'independent' && positive(version) && identifier(metric) && Object.hasOwn(model.metrics, metric));
    check(positive(minimum_units) && minimum_units >= 2 && minimum_units <= 5000);
    check(group_dimension !== unit_dimension && [group_dimension, unit_dimension].every(key =>
      identifier(key) && Object.hasOwn(model.dimensions, key)));
    const groups = groupNames(input.groups);
    check(groups.every(value => validLiteral(model.dimensions[group_dimension].type, value)));
    return { design, version, metric, group_dimension, unit_dimension, minimum_units, groups };
  } catch {
    throw new AnalysisError('ACCESS_DENIED');
  }
}

export function comparisonScope(goal, design, model) {
  const groups = groupNames(goal.groups);
  const approved = copyComparisonDesign(design, model);
  const { group_dimension, unit_dimension } = goal;
  check(approved.metric === goal.metric && approved.group_dimension === group_dimension &&
    approved.unit_dimension === unit_dimension && approved.groups.length === groups.length &&
    groups.every((label, i) => label === approved.groups[i]), 'ACCESS_DENIED');
  return { group_dimension, unit_dimension, groups, design_version: approved.version,
    minimum_units: approved.minimum_units };
}

const assumptions = ['independent_samples', 'approximately_normal_group_means', 'ignorable_missingness'];
const tolerance = (...values) => 16 * Number.EPSILON * Math.max(Number.MIN_VALUE, ...values.map(Math.abs));

export function validateComparison(input, request, evidence) {
  fields(input, ['version', 'method', 'alternative', 'confidence', 'adjustment', 'family_size', 'assumptions',
    'groups', 'contrasts', 'warnings', 'group_dimension', 'unit_dimension', 'design_version', 'minimum_units',
    'evidence_ids', 'causal_claim']);
  const { group_dimension, unit_dimension, design_version, minimum_units } = request;
  check(input.version === 1 && input.method === 'welch_t' && input.alternative === 'two-sided');
  check(input.confidence === 0.95 && input.adjustment === 'bonferroni' && input.causal_claim === false);
  check(input.group_dimension === group_dimension && input.unit_dimension === unit_dimension &&
    input.design_version === design_version && input.minimum_units === minimum_units);
  const assumptionsCopy = items(input.assumptions, assumptions.length);
  check(assumptions.every((name, index) => name === assumptionsCopy[index]));
  const evidence_ids = items(input.evidence_ids, 1);
  const record = evidence.get(evidence_ids[0]);
  check(evidence.size === 1 && record?.kind === 'metric' && record.dimension === group_dimension &&
    record.window === 'assessment' && record.operator === 'catalog_aggregate');
  let totalN = 0;
  const groups = items(input.groups, request.groups.length).map((group, index) => {
    fields(group, ['name', 'n', 'missing', 'mean']);
    const { name, n, missing, mean } = group;
    check(name === request.groups[index] && positive(n) && n >= minimum_units && missing === 0);
    check(Number.isFinite(mean) && Math.abs(mean) <= Number.MAX_SAFE_INTEGER);
    totalN += n;
    return { name, n, missing, mean };
  });
  check(groups.length === request.groups.length && totalN <= 10_000);
  const pairs = [];
  for (const [i, left] of groups.entries()) for (const right of groups.slice(i + 1)) pairs.push([left, right]);
  check(input.family_size === pairs.length);
  const contrasts = items(input.contrasts, pairs.length).map((contrast, index) => {
    fields(contrast, ['left', 'right', 'difference', 'standard_error', 'degrees_of_freedom', 'p_value',
      'p_adjusted', 'confidence_interval', 'significant', 'warning']);
    const [left, right] = pairs[index];
    check(contrast.left === left.name && contrast.right === right.name);
    const { difference, standard_error: se, degrees_of_freedom: df } = contrast;
    check(Number.isFinite(difference) && Number.isFinite(se) && se >= 2 ** -1022);
    const minimum = Math.min(left.n, right.n) - 1;
    const bound = left.n + right.n - 2;
    check(Number.isFinite(df) && df >= 1 && df >= minimum - tolerance(minimum) && df <= bound + tolerance(bound));
    check(Math.abs(difference - (left.mean - right.mean)) <= tolerance(left.mean, right.mean, difference));
    const inferred = welchInference(difference, se, df, pairs.length, 1 - input.confidence);
    for (const key of ['p_value', 'p_adjusted', 'warning', 'significant']) check(contrast[key] === inferred[key]);
    const interval = items(contrast.confidence_interval, 2);
    check(inferred.confidence_interval.every((value, i) => value === interval[i]));
    return { left: left.name, right: right.name, ...inferred };
  });
  check(contrasts.length === pairs.length);
  const warnings = items(input.warnings, 1);
  check(warnings.every(code => code === 'P_VALUE_UNDERFLOW') &&
    (warnings.length === 1) === contrasts.some(contrast => contrast.warning));
  return { version: 1, method: 'welch_t', alternative: 'two-sided', confidence: 0.95, adjustment: 'bonferroni',
    family_size: pairs.length, assumptions: assumptionsCopy, groups, contrasts, warnings, group_dimension,
    unit_dimension, design_version, minimum_units, evidence_ids, causal_claim: false };
}
