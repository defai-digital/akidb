// Licensed under the Apache License, Version 2.0.

export class AnalysisError extends Error {
  constructor(code) {
    super(code);
    this.name = 'AnalysisError';
    this.code = code;
  }
}

export function check(condition, code = 'INVALID_REQUEST') {
  if (!condition) throw new AnalysisError(code);
}

export function freeze(value) {
  if (typeof value !== 'object' || value === null) return value;
  for (const child of Object.values(value)) freeze(child);
  return Object.freeze(value);
}

// Keep the schema, the compiler allowlists and the public description together.
export const agentRuns = freeze({
  dataset: 'agent_runs',
  version: 1,
  columns: {
    workspace_id: { type: 'VARCHAR', nullable: false },
    run_id: { type: 'VARCHAR', nullable: false },
    revision: { type: 'BIGINT', nullable: false },
    agent_id: { type: 'VARCHAR', nullable: true },
    model_id: { type: 'VARCHAR', nullable: true },
    completed_at: { type: 'TIMESTAMP', nullable: true },
    outcome: { type: 'VARCHAR', nullable: true },
  },
  grain: ['workspace_id', 'run_id'],
  revision: 'revision',
  time_field: 'completed_at',
  timezone: 'UTC',
  dimensions: ['agent_id', 'model_id', 'day'],
  eligible_outcomes: ['succeeded', 'failed'],
  metrics: {
    success_rate: {
      version: 1, type: 'DECIMAL(9,8)', nullable: true, unit: 'fraction',
      aggregation: 'ratio_of_sums', numerator: 'succeeded_runs',
      denominator: 'run_count', zero_denominator: null, rounding: 'half_even',
    },
    run_count: {
      version: 1, type: 'BIGINT', nullable: false, unit: 'runs', aggregation: 'count',
    },
  },
});

// Accept data from a JSON request. Copy known fields before calling any
// asynchronous host code, so subsequent changes cannot alter the approved plan.
export function fields(value, required, optional = []) {
  check(value && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)));
  for (const key of Reflect.ownKeys(value)) {
    check((required.includes(key) || optional.includes(key)) &&
      Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'));
  }
  check(required.every(key => Object.hasOwn(value, key)));
}

export function items(input, limit, error = 'INVALID_REQUEST', invalidItem = 'INVALID_REQUEST') {
  check(Array.isArray(input));
  check(input.length <= limit, error);
  const copy = [];
  for (let i = 0; i < input.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(input, i);
    check(descriptor && Object.hasOwn(descriptor, 'value'), invalidItem);
    copy.push(descriptor.value);
  }
  check(Reflect.ownKeys(input).length === input.length + 1);
  return copy;
}

export function names(input, allowed, error) {
  const copy = [];
  for (const item of items(input, allowed.length, 'INVALID_REQUEST', error)) {
    check(allowed.includes(item), error);
    check(!copy.includes(item));
    copy.push(item);
  }
  return copy;
}

export function date(value) {
  if (typeof value !== 'string' || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value) ||
      value.startsWith('0000')) return false;
  const time = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

export const positive = n => Number.isSafeInteger(n) && n > 0;

export function validate(input) {
  fields(input, ['dataset', 'metrics', 'group_by', 'period', 'mode', 'budget'], ['rollup']);
  check(input.dataset === agentRuns.dataset && input.mode === 'exact');
  const metrics = names(input.metrics, Object.keys(agentRuns.metrics), 'UNKNOWN_METRIC');
  check(metrics.length > 0);
  const group_by = names(input.group_by, agentRuns.dimensions, 'UNKNOWN_DIMENSION');
  const rollup = Object.hasOwn(input, 'rollup') ? input.rollup : false;
  check(typeof rollup === 'boolean' && (!rollup || group_by.length > 0));

  const period = periodOf(input.period);
  return freeze({
    dataset: input.dataset, metrics, group_by, rollup, mode: input.mode,
    period, budget: requestBudget(input.budget),
  });
}

export function periodOf(input) {
  fields(input, ['start', 'end_exclusive', 'timezone']);
  const { start, end_exclusive, timezone } = input;
  check(date(start) && date(end_exclusive) && start < end_exclusive && timezone === 'UTC');
  return { start, end_exclusive, timezone };
}

export function requestBudget(input) {
  fields(input, ['max_rows', 'timeout_ms']);
  const { max_rows, timeout_ms } = input;
  check(positive(max_rows) && positive(timeout_ms));
  check(max_rows <= 10_000 && timeout_ms <= 60_000, 'LIMIT_EXCEEDED');
  return { max_rows, timeout_ms };
}

export function profilePlan(input) {
  fields(input, ['dataset', 'field', 'period', 'mode', 'budget']);
  return validate({
    dataset: input.dataset, metrics: ['run_count'], group_by: [input.field],
    period: input.period, mode: input.mode, budget: input.budget,
  });
}

export function identifier(text) {
  return typeof text === 'string' && text.length > 0 && text.length <= 1024 &&
    !text.includes('\0') && Buffer.from(text).toString() === text;
}

export function permit(plan, grant) {
  const denied = 'ACCESS_DENIED';
  check(grant && identifier(grant.workspace_id) && typeof grant.read === 'function', denied);
  check(Array.isArray(grant.metrics) && plan.metrics.every(m => grant.metrics.includes(m)), denied);
  check(Array.isArray(grant.dimensions) && plan.group_by.every(d => grant.dimensions.includes(d)), denied);
  const limits = grant.budget;
  check(limits && positive(limits.max_rows) && positive(limits.timeout_ms) && positive(limits.max_bytes), denied);
  check(plan.budget.max_rows <= limits.max_rows && plan.budget.timeout_ms <= limits.timeout_ms, 'LIMIT_EXCEEDED');

  const snapshot = grant.snapshot;
  check(snapshot?.complete === true, 'INCOMPLETE_SOURCE');
  const { id, cutoff_revision, observed_at } = snapshot;
  check(identifier(id) && typeof cutoff_revision === 'bigint' && cutoff_revision >= 0n &&
    cutoff_revision <= 9223372036854775807n, 'INVALID_SOURCE');
  checkObservation(observed_at);
  const partitions = grant.run_partitions ?? 1;
  check(positive(partitions) && partitions <= 64, 'LIMIT_EXCEEDED');
  return {
    workspace: grant.workspace_id, cutoff: cutoff_revision, read: grant.read.bind(grant),
    maxBytes: limits.max_bytes, partitions,
    source: { dataset: agentRuns.dataset, version: agentRuns.version,
      snapshot_id: id, cutoff_revision: String(cutoff_revision), observed_at, complete: true },
  };
}

export function checkObservation(observed_at) {
  check(typeof observed_at === 'string' && /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,9})?Z$/.test(observed_at) &&
    date(observed_at.slice(0, 10)), 'INVALID_SOURCE');
}

export function observationNs(value) {
  checkObservation(value);
  return BigInt(Date.parse(value.slice(0, 19) + 'Z')) * 1_000_000n +
    BigInt(value.slice(20, -1).padEnd(9, '0'));
}
