// Licensed under the Apache License, Version 2.0.

import {
  AnalysisError, check, checkObservation, date, fields, freeze, identifier, items, names,
  periodOf, positive, requestBudget,
} from './contract.mjs';

const registered = new WeakSet();
const reserved = ['constructor', 'prototype', '__proto__', 'grouping_id', 'workspace_id'];
const decimal = /^DECIMAL\(([1-9]\d?),([1-9]\d?|0)\)$/;
const numeric = type => type === 'BIGINT' || type === 'INTEGER' || decimal.test(type);
const temporal = type => type === 'DATE' || type === 'TIMESTAMP';
const has = (object, key) => typeof key === 'string' && Object.hasOwn(object, key);

function name(key, scope = false) {
  check(typeof key === 'string' && /^[a-z][a-z0-9_]{0,62}$/.test(key));
  check(!reserved.includes(key) || (scope && key === 'workspace_id'));
  return key;
}

function dictionary(value, max, normalize, columns = false) {
  check(value && typeof value === 'object' && !Array.isArray(value));
  const keys = Object.getOwnPropertyNames(value);
  check(keys.length <= max);
  fields(value, keys);
  return Object.fromEntries(keys.map(key => [name(key, columns), normalize(value[key], key)]));
}

function columnsOf(value) {
  const columns = dictionary(value, 64, column => {
    fields(column, ['type', 'nullable'], ['unit']);
    const { type, nullable } = column;
    check(typeof type === 'string' && typeof nullable === 'boolean');
    const match = decimal.exec(type);
    if (match) check(+match[1] <= 38 && +match[2] <= +match[1]);
    else check(['VARCHAR', 'INTEGER', 'BIGINT', 'BOOLEAN', 'DATE', 'TIMESTAMP'].includes(type));
    if (has(column, 'unit')) {
      check(identifier(column.unit));
      return { type, nullable, unit: column.unit };
    }
    return { type, nullable };
  }, true);
  check(columns.workspace_id?.type === 'VARCHAR' && !columns.workspace_id.nullable);
  return columns;
}

function columnOf(columns, key) {
  check(has(columns, name(key)));
  return columns[key];
}

function relationshipOf(columns, input) {
  fields(input, ['table', 'version', 'cardinality', 'key', 'target_key', 'columns']);
  const { table, version, cardinality, key, target_key } = input;
  name(table);
  check(positive(version) && ['many_to_one', 'one_to_one'].includes(cardinality));
  const target = columnsOf(input.columns);
  const right = columnOf(target, target_key);
  check(!right.nullable && columnOf(columns, key).type === right.type);
  return { table, version, cardinality, key, target_key, columns: target };
}

function dimensionOf(columns, relationships, input) {
  fields(input, ['column', 'version'], ['relationship', 'bucket']);
  check(positive(input.version));
  if (has(input, 'relationship')) {
    check(has(relationships, input.relationship));
    columns = relationships[input.relationship].columns;
  }
  const column = columnOf(columns, input.column);
  if (has(input, 'bucket')) {
    check(temporal(column.type) && ['day', 'week', 'month', 'quarter', 'year'].includes(input.bucket));
  }
  const result = { column: input.column, version: input.version,
    type: input.bucket ? 'DATE' : column.type, nullable: column.nullable || !!input.relationship };
  if (has(input, 'relationship')) result.relationship = input.relationship;
  if (has(input, 'bucket')) result.bucket = input.bucket;
  if (column.unit) result.unit = column.unit;
  return result;
}

// JSON numbers never pass through doubles en route to integral/decimal SQL columns.
export function validLiteral(type, value) {
  if (!identifier(value) && !(type === 'VARCHAR' && value === '')) return false;
  if (type === 'VARCHAR') return true;
  if (type === 'BOOLEAN') return ['true', 'false'].includes(value);
  if (type === 'DATE') return date(value);
  if (type === 'TIMESTAMP') {
    return date(value.slice(0, 10)) &&
      /^.{10}T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,6})?Z$/.test(value);
  }
  const number = /^-?(0|[1-9]\d*)(?:\.(\d+))?$/.exec(value);
  if (!number) return false;
  const declared = decimal.exec(type);
  if (declared) {
    return (number[1] === '0' ? 0 : number[1].length) <= +declared[1] - +declared[2] &&
      (number[2]?.length ?? 0) <= +declared[2];
  }
  if (number[2] || value.length > 20) return false;
  const n = BigInt(value);
  return BigInt.asIntN(type === 'INTEGER' ? 32 : 64, n) === n;
}

function predicate(input, property, allowed) {
  fields(input, [property, 'op'], ['value']);
  const key = input[property];
  check(has(allowed, key) && key !== 'workspace_id');
  const { op } = input;
  if (['is_null', 'not_null'].includes(op)) {
    check(!has(input, 'value'));
    return { [property]: key, op };
  }
  check(['eq', 'neq', 'lt', 'lte', 'gt', 'gte'].includes(op));
  check(has(input, 'value') && validLiteral(allowed[key].type, input.value));
  return { [property]: key, op, value: input.value };
}

function metricOf(columns, input) {
  fields(input, ['version', 'aggregation', 'unit'], ['filter', 'column', 'numerator', 'denominator']);
  const { version, aggregation, unit } = input;
  check(positive(version) && identifier(unit));
  const result = { version, aggregation, unit };
  if (has(input, 'filter')) result.filter = predicate(input.filter, 'column', columns);
  if (aggregation === 'ratio_of_sums') {
    check(!has(input, 'column'));
    for (const key of ['numerator', 'denominator']) {
      check(numeric(columnOf(columns, input[key]).type));
      result[key] = input[key];
    }
  } else {
    check(!has(input, 'numerator') && !has(input, 'denominator'));
    if (aggregation === 'count') check(!has(input, 'column'));
    else {
      check(['count_distinct', 'sum', 'avg', 'min', 'max'].includes(aggregation));
      const column = columnOf(columns, input.column);
      check(aggregation === 'count_distinct' || numeric(column.type));
      result.column = input.column;
    }
  }
  return result;
}

/** Compile the host's data-only model into an immutable registration. */
export function registerDataset(input) {
  try {
    fields(input, ['dataset', 'version', 'columns', 'grain', 'metrics', 'dimensions'],
      ['time_field', 'relationships']);
    const dataset = name(input.dataset);
    const { version } = input;
    check(positive(version));
    const columns = columnsOf(input.columns);
    const grain = names(input.grain, Object.keys(columns));
    check(grain.length >= 2 && grain.length <= 8 && grain[0] === 'workspace_id');
    check(grain.every(key => !columns[key].nullable));
    const relationships = has(input, 'relationships')
      ? dictionary(input.relationships, 8, v => relationshipOf(columns, v)) : {};
    const dimensions = dictionary(input.dimensions, 32, v => dimensionOf(columns, relationships, v));
    const metrics = dictionary(input.metrics, 32, v => metricOf(columns, v));
    const measureNames = Object.keys(metrics);
    check(measureNames.length && measureNames.every(key => !has(dimensions, key)));
    const model = { dataset, version, columns, grain, relationships, dimensions, metrics };
    if (has(input, 'time_field')) {
      check(temporal(columnOf(columns, input.time_field).type));
      model.time_field = input.time_field;
    }
    freeze(model);
    registered.add(model);
    return model;
  } catch {
    throw new AnalysisError('INVALID_CATALOG');
  }
}

const withoutValues = ({ dimension, op }) => ({ dimension, op });

export function catalogPlan(model, input, profile) {
  check(registered.has(model), 'INVALID_CATALOG');
  fields(input, ['dataset', 'version', 'mode', 'budget', ...(profile ? ['field'] : ['metrics', 'group_by'])],
    ['filters', 'period', ...(profile ? [] : ['grouping', 'top_k'])]);
  check(input.dataset === model.dataset && input.mode === 'exact');
  check(input.version === model.version, 'VERSION_MISMATCH');
  const plan = { dataset: model.dataset, version: model.version, mode: 'exact',
    budget: requestBudget(input.budget), filters: [] };
  if (has(input, 'period')) {
    check(model.time_field);
    plan.period = periodOf(input.period);
  }
  if (has(input, 'filters')) {
    plan.filters = items(input.filters, 8).map(f => predicate(f, 'dimension', model.dimensions));
  }
  if (profile) {
    check(has(model.dimensions, input.field), 'UNKNOWN_DIMENSION');
    plan.field = input.field;
  } else {
    plan.metrics = names(input.metrics, Object.keys(model.metrics), 'UNKNOWN_METRIC');
    plan.group_by = names(input.group_by, Object.keys(model.dimensions), 'UNKNOWN_DIMENSION');
    plan.grouping = has(input, 'grouping') ? input.grouping : 'detail';
    check(plan.metrics.length > 0 && plan.metrics.length <= 12);
    check(['detail', 'rollup', 'cube'].includes(plan.grouping));
    check(plan.group_by.length <= (plan.grouping === 'cube' ? 4 : 6));
    check(plan.grouping === 'detail' || plan.group_by.length > 0);
    if (has(input, 'top_k')) {
      fields(input.top_k, ['metric', 'limit']);
      const { metric, limit } = input.top_k;
      check(plan.grouping === 'detail' && plan.group_by.length && plan.metrics.includes(metric));
      check(positive(limit) && limit <= plan.budget.max_rows);
      plan.top_k = { metric, limit };
    }
  }
  // Bind this permit check to the exact validated pair. A host cannot
  // substitute a newer registration between planning and authorization.
  return {
    plan: freeze(plan), publicPlan: freeze({ ...plan, filters: plan.filters.map(withoutValues) }),
    authorize: (_, grant) => authorizeDataset(model, plan, grant),
  };
}

function usedDimensions(plan) {
  return [...new Set([...(plan.group_by ?? [plan.field]), ...plan.filters.map(f => f.dimension)])];
}

function authorizeDataset(model, plan, grant) {
  const denied = 'ACCESS_DENIED';
  check(grant?.dataset === model && identifier(grant.workspace_id) && typeof grant.read === 'function', denied);
  const permits = (list, column) => Array.isArray(list) && list.includes(column);
  if (plan.field) check(permits(grant.profiles, plan.field), denied);
  else check(plan.metrics.every(key => permits(grant.metrics, key)), denied);
  check(usedDimensions(plan).every(key => permits(grant.dimensions, key)), denied);
  const limits = grant.budget;
  check(limits && [limits.timeout_ms, limits.max_bytes, limits.max_rows].every(positive), denied);
  check(plan.budget.max_rows <= limits.max_rows && plan.budget.timeout_ms <= limits.timeout_ms, 'LIMIT_EXCEEDED');
  check(grant.snapshot?.complete === true, 'INCOMPLETE_SOURCE');
  const { id, observed_at } = grant.snapshot;
  check(identifier(id), 'INVALID_SOURCE');
  checkObservation(observed_at);
  let constraints = [];
  try {
    if (grant.constraints !== undefined) {
      constraints = items(grant.constraints, 8).map(c => predicate(c, 'column', model.columns));
    }
  } catch {
    throw new AnalysisError(denied);
  }
  const relationships = [...new Set(usedDimensions(plan).map(key =>
    model.dimensions[key].relationship).filter(Boolean))];
  const versions = (list, dictionary) => Object.fromEntries(list.map(k => [k, dictionary[k].version]));
  return {
    workspace: grant.workspace_id, read: grant.read.bind(grant), maxBytes: limits.max_bytes,
    constraints, relationships, maxGroups: Math.min(10_000, limits.max_rows),
    source: { dataset: model.dataset, version: model.version, snapshot_id: id, observed_at, complete: true,
      relationships: versions(relationships, model.relationships),
      dimensions: versions(usedDimensions(plan), model.dimensions),
      metrics: versions(plan.metrics ?? [], model.metrics) },
  };
}
