// Licensed under the Apache License, Version 2.0.

import { freeze } from './contract.mjs';
import { digest } from './runtime.mjs';

export const plannerVersion = 9;

// Record authorized semantics without disclosing physical key names, filters,
// the workspace, or the names of restricted inputs to a derived metric.
export function planDetails(model, request, coverage) {
  const { goal, dataset, dataset_version, metric, metric_version, snapshot } = request;
  const branched = Object.hasOwn(request, 'max_branches') && request.max_branches === 2;
  const adaptive = request.dimension_order === 'adaptive';
  const selected = new Set(request.allowed_dimensions);
  if (request.time_dimension) selected.add(request.time_dimension);
  if (request.population_gate) selected.add(request.population_gate.time_dimension);
  const dimensions = [...selected].map(dimension => {
    const { version, relationship, bucket, nullable } = model.dimensions[dimension];
    const join = relationship && model.relationships[relationship];
    return { dimension, version, nullable, ...(bucket && { bucket }),
      ...(join && { join: { version: join.version, cardinality: join.cardinality } }) };
  });
  const semantics = {
    grain: { scope: 'workspace', key_count: model.grain.length - 1 },
    dimensions, unit: request.unit, timezone: 'UTC', aggregation: request.aggregation,
    nulls: 'sql_aggregate', division_by_zero: 'null',
    ...(goal === 'diagnose_change' && { ranking: {
      order: 'absolute_contribution_desc', tie_break: 'utf16_asc_nulls_last',
      prefer_visible: !!request.drill_down && request.allow_ratio_contributions,
      ...(branched && { max_branches: 2 }),
      ...(adaptive && { dimension_order: 'adaptive' }),
    } }),
  };
  const operators = goal === 'compare_groups' ? ['welch_t'] : goal === 'profile_quality' ?
    ['catalog_profile', 'total_variation'] : goal === 'discover_anomaly' ? ['seasonal_mad', 'seasonal_theil_sen']
    : [request.allow_ratio_contributions ? 'symmetric_ratio_change' : 'additive_difference'];
  if (request.drill_down) operators.push('ranked_drill_down');
  if (request.population_gate) operators.push('catalog_population');
  const details = {
    source: { dataset, version: dataset_version, snapshot_id: snapshot.id, observed_at: snapshot.observed_at,
      complete: true, coverage: coverage ?? null },
    metric: { metric, version: metric_version }, semantics,
    planner_version: plannerVersion,
    operators: ['catalog_aggregate', ...operators].map(operator => ({
      operator, version: operator === 'ranked_drill_down' && branched ? 2 : 1,
    })),
  };
  return freeze({ ...details, plan_fingerprint: digest({ request, details }) });
}
