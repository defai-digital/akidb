// Licensed under the Apache License, Version 2.0.

import { validLiteral } from './catalog.mjs';
import { check, identifier } from './contract.mjs';
import { toObservation } from './observations.mjs';
import { compareGroups } from './statistics.mjs';

const valid = condition => check(condition, 'INVALID_RESULT');

/** Compare exact aggregates over a host-declared family of independent units. */
export async function runGroupComparison(model, request, execute, { coverageWarning } = {}) {
  const { metric, period, group_dimension, unit_dimension, groups, minimum_units, design_version } = request;
  const warnings = new Set();
  const evidence = [];
  const finish = (outcome, comparison) => ({
    outcome, claims: [], evidence, warnings: [...warnings], ...(comparison && { comparison }),
  });
  const { aggregation } = model.metrics[metric];
  if (aggregation !== 'count' && aggregation !== 'sum') {
    warnings.add('UNSUPPORTED_COMPARISON_METRIC');
    return finish('insufficient_data');
  }
  if (coverageWarning) {
    warnings.add(coverageWarning);
    return finish('insufficient_data');
  }

  check(request.budget.max_queries >= 1, 'LIMIT_EXCEEDED');
  const reply = await execute(period, [group_dimension, unit_dimension]);
  const { result } = reply;
  valid(result?.exact === true && Array.isArray(result.rows) && result.groups_evaluated === result.rows.length &&
    Array.isArray(result.warnings) && result.warnings.every(identifier) && identifier(reply.evidence?.evidence_id));
  evidence.push(reply.evidence);
  for (const warning of result.warnings) warnings.add(warning);
  if (warnings.has('OUTSIDE_COVERAGE') || warnings.has('COVERAGE_UNKNOWN') ||
      warnings.has('SNAPSHOT_BEFORE_ASSESSMENT_END')) return finish('insufficient_data');

  const groupType = model.dimensions[group_dimension].type;
  const unitType = model.dimensions[unit_dimension].type;
  const samples = new Map(groups.map(name => [name, { name, units: new Set(), values: [] }]));
  const units = new Set();
  const numbers = new Map();
  let unusable = false;
  function refuse(code) {
    warnings.add(code);
    unusable = true;
  }

  for (const row of result.rows) {
    valid(row && typeof row === 'object' && Object.hasOwn(row, group_dimension) &&
      Object.hasOwn(row, unit_dimension) && Object.hasOwn(row, metric));
    const group = row[group_dimension];
    const unit = row[unit_dimension];
    const text = row[metric];
    valid((group === null || validLiteral(groupType, group)) && (unit === null || validLiteral(unitType, unit)) &&
      (text === null || typeof text === 'string'));
    const sample = samples.get(group);
    if (!sample) continue;
    valid(!sample.units.has(unit));
    sample.units.add(unit);
    if (unit === null) refuse('MISSING_UNIT_IDENTITY');
    else if (units.has(unit)) refuse('OVERLAPPING_UNITS');
    else units.add(unit);

    if (text === null) {
      refuse('MISSING_OBSERVATIONS');
    } else {
      if (aggregation === 'count') valid(/^(0|[1-9]\d{0,18})$/.test(text) && BigInt(text) <= 9223372036854775807n);
      const value = toObservation(text, numbers);
      if (value === null) refuse('UNSAFE_COMPARISON_VALUE');
      else sample.values.push(value);
    }
  }

  const observations = [...samples.values()].map(({ name, values }) => ({ name, values }));
  if (observations.some(({ values }) => values.length < minimum_units)) refuse('INSUFFICIENT_SAMPLE');
  if (unusable) return finish('insufficient_data');

  const comparison = compareGroups({ design: 'independent', confidence: 0.95, groups: observations });
  for (const warning of comparison.warnings) warnings.add(warning);
  if (comparison.contrasts.some(({ significant }) => significant === null)) return finish('insufficient_data');
  return finish('verified', {
    ...comparison, group_dimension, unit_dimension, design_version, minimum_units, causal_claim: false,
    evidence_ids: [reply.evidence.evidence_id],
  });
}
