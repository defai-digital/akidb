// Licensed under the Apache License, Version 2.0.
// Portable example for a trusted host after policy, row-scope and format checks.
// Translate one chart query into an exact SDK plan, or return null.

import { isProxy } from 'node:util/types';

const ops = {
  '==': 'eq', '!=': 'neq', '<': 'lt', '<=': 'lte', '>': 'gt', '>=': 'gte',
  'IS NULL': 'is_null', 'IS NOT NULL': 'not_null',
};
// These defaults are materialized by the AX BI Rails query normalizer.
const workerDefaults = { row_offset: 0, is_rowcount: false, result_type: 'full', time_range: 'No filter' };
const has = (object, key) => typeof key === 'string' && Object.hasOwn(object, key);
function unsupported() { throw new TypeError('Unsupported chart request'); }

function data(object, key) {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor || !Object.hasOwn(descriptor, 'value')) unsupported();
  return descriptor.value;
}

function exact(value, required, optional = []) {
  if (!value || typeof value !== 'object' || isProxy(value) || Array.isArray(value)) unsupported();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) unsupported();
  for (const key of Reflect.ownKeys(value)) {
    if (!required.includes(key) && !optional.includes(key)) unsupported();
    data(value, key);
  }
  for (const key of required) if (!Object.hasOwn(value, key)) unsupported();
}

function list(value, max) {
  if (isProxy(value) || !Array.isArray(value)) unsupported();
  const length = data(value, 'length');
  if (length > max || Reflect.ownKeys(value).length !== length + 1) unsupported();
  return Array.from({ length }, (_, index) => data(value, index));
}

function projection(value, max, allowed) {
  const names = list(value, max);
  if (new Set(names).size !== names.length || names.some(name => !has(allowed, name))) unsupported();
  return names;
}

function filterOf(item, dimensions) {
  exact(item, ['col', 'op'], ['val']);
  const { col, op } = item;
  if (!has(dimensions, col) || !has(ops, op)) unsupported();
  if (op === 'IS NULL' || op === 'IS NOT NULL') {
    if (Object.hasOwn(item, 'val')) unsupported();
    return { dimension: col, op: ops[op] };
  }
  const value = data(item, 'val');
  if (typeof value !== 'string') unsupported();
  return { dimension: col, op: ops[op], value };
}

function budgetOf(input) {
  exact(input, ['max_rows', 'timeout_ms']);
  const max_rows = data(input, 'max_rows');
  const timeout_ms = data(input, 'timeout_ms');
  if (!Number.isSafeInteger(max_rows) || max_rows < 1 || max_rows > 10_000 ||
      !Number.isSafeInteger(timeout_ms) || timeout_ms < 1 || timeout_ms > 60_000) unsupported();
  return { max_rows, timeout_ms };
}

// Names and types must have identical meaning in the application catalog.
// Validate the enclosing context before calling this function. The SDK
// separately validates literals, permissions and the complete group count.
export function planChart(model, query, budget) {
  try {
    const { dataset, version, dimensions, metrics: available } = model;
    const limits = budgetOf(budget);
    exact(query, ['columns', 'metrics'], ['filters', 'orderby', 'row_limit', 'extras', ...Object.keys(workerDefaults)]);
    for (const [key, value] of Object.entries(workerDefaults)) {
      if (Object.hasOwn(query, key) && !Object.is(data(query, key), value)) unsupported();
    }
    if (Object.hasOwn(query, 'extras')) exact(data(query, 'extras'), []);
    const group_by = projection(query.columns, 6, dimensions);
    const metrics = projection(query.metrics, 12, available);
    if (!metrics.length) return null;

    // SDK detail rows already use this order with NULLs last. Decline
    // every other explicit order so a caller never gets a different sort.
    if (Object.hasOwn(query, 'orderby')) {
      const orderby = list(data(query, 'orderby'), group_by.length);
      if (orderby.length && orderby.length !== group_by.length) unsupported();
      for (let i = 0; i < orderby.length; i++) {
        const pair = list(orderby[i], 2);
        if (pair.length !== 2 || pair[0] !== group_by[i] || pair[1] !== true) unsupported();
      }
    }

    const plan = { dataset, version, mode: 'exact', group_by, metrics, budget: limits };
    if (Object.hasOwn(query, 'filters')) {
      plan.filters = list(data(query, 'filters'), 8).map(item => filterOf(item, dimensions));
    }
    if (Object.hasOwn(query, 'row_limit')) {
      const row_limit = data(query, 'row_limit');
      if (!Number.isSafeInteger(row_limit) || row_limit < 1 || row_limit > 10_000) unsupported();
      plan.budget.max_rows = Math.min(plan.budget.max_rows, row_limit);
    }
    return plan;
  } catch {
    return null;
  }
}
