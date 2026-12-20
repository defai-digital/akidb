// Licensed under the Apache License, Version 2.0.

import { setImmediate } from 'node:timers/promises';
import { isProxy } from 'node:util/types';
import { analyze } from 'akidb-a';
import { fields, items } from '../src/contract.mjs';
import { digest, inheritRuntimeHost } from '../src/runtime.mjs';
import { planChart } from './chart-query.mjs';

const bucketCount = 10_000;
const integerType = /^U?(?:TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT)$/;

function pinScope({ workspace_id, snapshot, constraints = [] }) {
  if (typeof workspace_id !== 'string' || !workspace_id || snapshot?.complete !== true ||
      typeof snapshot.id !== 'string' || !snapshot.id || typeof snapshot.observed_at !== 'string' ||
      !Array.isArray(constraints) || constraints.length > 8) return null;
  const { id, observed_at, coverage } = snapshot;
  return { id, observed_at, identity: digest([workspace_id, id, observed_at, coverage, constraints.map(digest).sort()]) };
}

// The authorized host knows the ordered schema even for an empty chart.
function pinSchema(input, plan) {
  const names = [...plan.group_by, ...plan.metrics];
  const columns = items(input, names.length);
  if (columns.length !== names.length) return null;
  return columns.map((column, index) => {
    fields(column, ['name', 'type'], ['scale']);
    const { name, type, scale } = column;
    if (name !== names[index] || typeof type !== 'string' || !type ||
      (type === 'DECIMAL' ? !Number.isSafeInteger(scale) : scale !== undefined)) {
      throw new TypeError('Expected an ordered chart schema');
    }
    return { name, type, scale };
  });
}

// Copy only exact values from the owner's unformatted rows while they are
// still private to the host. Existing display formatting can run immediately.
function copyRows(rows, columns, limit) {
  if (!Array.isArray(rows) || isProxy(rows) || rows.length > limit ||
    Reflect.ownKeys(rows).length !== rows.length + 1) return null;
  const copied = [];
  for (let i = 0; i < rows.length; i++) {
    const row = Object.getOwnPropertyDescriptor(rows, i)?.value;
    if (!row || typeof row !== 'object' || isProxy(row) || ![Object.prototype, null].includes(Object.getPrototypeOf(row)) ||
      Reflect.ownKeys(row).length !== columns.length) return null;
    const values = [];
    for (const { name } of columns) {
      const property = Object.getOwnPropertyDescriptor(row, name);
      if (!property || !Object.hasOwn(property, 'value')) return null;
      const { value } = property;
      if (value !== null && !['string', 'boolean', 'bigint'].includes(typeof value) && !Number.isSafeInteger(value)) return null;
      values.push(value);
    }
    copied.push(values);
  }
  return copied;
}

function matches(baseline, columns, candidate) {
  return candidate.schema.length === columns.length && candidate.schema.every((column, index) =>
    column.name === columns[index].name && column.type === columns[index].type && column.scale === columns[index].scale) &&
    baseline.length === candidate.rows.length && baseline.every((row, index) => row.every((value, offset) => {
      const observed = candidate.rows[index][columns[offset].name];
      const { type } = candidate.schema[offset];
      if (value === null || typeof value === 'string') return value === observed;
      if (typeof value === 'boolean') return type === 'BOOLEAN' && String(value) === observed;
      return integerType.test(type) && String(value) === observed;
    }));
}

/**
 * A trusted host supplies an authorized baseline callback and an independent
 * read-only candidate owner on the same immutable snapshot. The host keeps the
 * candidate owner alive until drain() and supplies the baseline's authorized
 * workspace, snapshot and constraints. Only the baseline serves the chart.
 */
export function createChartShadow({ model, candidateHost, budget, sample_rate_bps = 0 }) {
  if (!Number.isSafeInteger(sample_rate_bps) || sample_rate_bps < 0 || sample_rate_bps > bucketCount) {
    throw new RangeError('Expected a sample rate between 0 and 10000 basis points');
  }
  let enabled = false;
  let generation = 0;
  let active;
  const counters = { baseline_successes: 0, baseline_errors: 0, attempted: 0, matched: 0, mismatched: 0, empty_matches: 0 };
  const skips = { disabled: 0, unsampled: 0, unsupported: 0, busy: 0, unsupported_rows: 0,
    cancelled: 0, deadline: 0, denied: 0, scope_changed: 0, owner_error: 0 };

  async function compare({ plan, scope, rows, columns, controller, callerSignal }) {
    const signals = [controller.signal, callerSignal, candidateHost?.signal].filter(Boolean);
    const signal = AbortSignal.any(signals);
    let scopeChanged = false;
    let expired = false;
    const pendingOwnerWork = new Set();
    function track(result) {
      const pending = Promise.resolve(result);
      pendingOwnerWork.add(pending);
      const release = () => pendingOwnerWork.delete(pending);
      pending.then(release, release);
      return pending;
    }
    const timer = setTimeout(() => { expired = true; controller.abort(); }, plan.budget.timeout_ms);
    timer.unref();
    try {
      // Yield to the caller so the live response can proceed before shadow work.
      await setImmediate(undefined, { signal });
      counters.attempted++;
      const wrapped = inheritRuntimeHost(candidateHost, {
        signal,
        async authorize(plan, operationSignal, operation) {
          const grant = await track(candidateHost.authorize(plan, operationSignal, operation));
          operationSignal.throwIfAborted();
          if (!grant) return grant;
          const { read, snapshot, constraints, ...rest } = grant;
          const captured = { ...rest, snapshot: structuredClone(snapshot), constraints: structuredClone(constraints) };
          if (pinScope(captured)?.identity !== scope.identity) {
            scopeChanged = true;
            return null;
          }
          if (typeof read === 'function') {
            captured.read = (...readArgs) => track(read.call(grant, ...readArgs));
          }
          return captured;
        },
      });
      const result = await analyze(model, plan, wrapped);
      signal.throwIfAborted();
      if (result.source.snapshot_id !== scope.id || result.source.observed_at !== scope.observed_at) {
        skips.scope_changed++;
      } else if (!matches(rows, columns, result)) {
        counters.mismatched++;
      } else {
        counters.matched++;
        if (!rows.length) counters.empty_matches++;
      }
    } catch (error) {
      if (expired || error?.code === 'TIMEOUT') skips.deadline++;
      else if (signal.aborted || error?.code === 'CANCELLED') skips.cancelled++;
      else if (scopeChanged) skips.scope_changed++;
      else if (error?.code === 'ACCESS_DENIED') skips.denied++;
      else skips.owner_error++;
    } finally {
      clearTimeout(timer);
      // Cancellation can settle the SDK call before the owner has finished.
      // Keep the shadow slot occupied until authorization and reads settle.
      await Promise.allSettled(pendingOwnerWork);
    }
  }

  return {
    setEnabled(value) {
      if (typeof value !== 'boolean') throw new TypeError('Expected a boolean shadow switch');
      if (enabled !== value) generation++;
      enabled = value;
      if (!enabled) active?.controller.abort();
    },
    async run({ query, sample_bucket, scope, baseline_schema, signal, readBaseline }) {
      const generationAtStart = generation;
      let reason;
      let plan;
      let pinned;
      let columns;
      try {
        if (!enabled) reason = 'disabled';
        else if (!Number.isSafeInteger(sample_bucket) || sample_bucket < 0 || sample_bucket >= bucketCount ||
          sample_bucket >= sample_rate_bps) reason = 'unsampled';
        else {
          plan = planChart(model, query, budget);
          pinned = pinScope(scope);
          columns = plan && pinSchema(baseline_schema, plan);
          if (!plan || !pinned || !columns) reason = 'unsupported';
        }
      } catch { reason = 'unsupported'; }

      let displayed;
      try { displayed = await readBaseline(signal); }
      catch (error) { counters.baseline_errors++; throw error; }
      counters.baseline_successes++;

      if (!reason && (!enabled || generation !== generationAtStart)) reason = 'disabled';
      if (!reason && signal?.aborted) reason = 'cancelled';
      if (!reason && active) reason = 'busy';
      if (reason) skips[reason]++;
      else {
        try {
          const rows = copyRows(displayed, columns, plan.budget.max_rows);
          if (!rows) skips.unsupported_rows++;
          else {
            const controller = new AbortController();
            const work = compare({ plan, scope: pinned, rows, columns, controller, callerSignal: signal })
              .catch(() => { skips.owner_error++; }).finally(() => { active = undefined; });
            active = { controller, work };
          }
        } catch { skips.owner_error++; }
      }
      return displayed;
    },
    status() {
      return { enabled, active: Boolean(active), ...counters,
        skipped: Object.values(skips).reduce((sum, count) => sum + count, 0), skip_reasons: { ...skips } };
    },
    async drain() {
      // Fence baselines still being served. They must never start a new
      // comparison after the owner has been drained for shutdown.
      generation++;
      await active?.work;
    },
  };
}
