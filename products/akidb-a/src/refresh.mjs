// Licensed under the Apache License, Version 2.0.

import { addAbortListener } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { agentRuns, AnalysisError, check, identifier, permit, validate } from './contract.mjs';
import { digest, openStore, sanitized } from './refresh-store.mjs';
import { finalize } from './runs.mjs';

const invalid = 'INVALID_SOURCE';
const incomplete = 'INCOMPLETE_SOURCE';
export const uint = n => typeof n === 'bigint' && n >= 0n && n <= 9223372036854775807n;
const text = s => typeof s === 'string' && s.length <= 65_536 && s.isWellFormed();

// Normalize SQL and ISO UTC spellings to DuckDB TIMESTAMP precision.
export function timestamp(s) {
  if (s === null) return null;
  check(typeof s === 'string' && s.length <= 27, invalid);
  const match = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?Z?$/.exec(s);
  check(match && !s.startsWith('0000'), invalid);
  const second = match[1] + 'T' + match[2];
  const date = new Date(second + 'Z');
  check(Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 19) === second, invalid);
  return second + '.' + (match[3] ?? '').padEnd(6, '0');
}

function buckets(plan, dimensions) {
  const keys = [];
  for (let dropped = 0; dropped <= (plan.rollup ? plan.group_by.length : 0); dropped++) {
    const record = {};
    plan.group_by.forEach((key, i) => {
      record[key] = i < plan.group_by.length - dropped ? dimensions[key] : null;
    });
    if (plan.rollup) record.grouping_id = String((1 << dropped) - 1);
    keys.push(JSON.stringify(record));
  }
  return keys;
}

function apply(store, plan, access, event) {
  check(event && event.workspace_id === access.workspace, invalid);
  const { run_id, revision } = event;
  check(text(run_id) && run_id.length && uint(revision) && revision <= access.snapshot.cutoff_revision, invalid);
  let fields = null;
  let contribution = null;
  if (event.deleted === true) {
    check(['agent_id', 'model_id', 'completed_at', 'outcome'].every(key => !Object.hasOwn(event, key)), invalid);
  } else {
    const { agent_id, model_id, outcome } = event;
    check((!Object.hasOwn(event, 'deleted') || event.deleted === false) &&
      [agent_id, model_id, outcome].every(s => s === null || text(s)), invalid);
    const completed = timestamp(event.completed_at);
    fields = [agent_id, model_id, completed, outcome];
    if (agentRuns.eligible_outcomes.includes(outcome)) {
      check(completed !== null, invalid);
      const day = completed.slice(0, 10);
      if (day >= plan.period.start && day < plan.period.end_exclusive) {
        contribution = {
          win: Number(plan.metrics.includes('success_rate') && outcome === 'succeeded'),
          buckets: buckets(plan, { agent_id, model_id, day }),
        };
      }
    }
  }
  // Every revision, including superseded rows and tombstones, participates
  // in conflict detection. Only the latest eligible contribution is counted.
  store.apply(digest(run_id), revision, digest(fields), contribution);
}

function grantFor(plan, grant) {
  check(grant && identifier(grant.source_id) && identifier(grant.principal_id) &&
    identifier(grant.policy_version), 'ACCESS_DENIED');
  const { workspace, source, maxBytes, cutoff } = permit(plan, {
    workspace_id: grant.workspace_id, snapshot: grant.snapshot, metrics: grant.metrics,
    dimensions: grant.dimensions, budget: grant.budget, read: grant.readSnapshot,
  });
  const { position } = grant.snapshot;
  check(uint(position) && (grant.readChanges == null || typeof grant.readChanges === 'function'), invalid);
  const snapshot = Object.freeze({
    id: source.snapshot_id, observed_at: source.observed_at, cutoff_revision: cutoff, position,
  });
  const { budget, ...semantics } = plan;
  const scope = digest([1, agentRuns, semantics, grant.source_id, workspace,
    grant.principal_id, grant.policy_version]);
  return {
    scope, snapshot, source, workspace, maxBytes, sourceId: grant.source_id,
    readSnapshot: grant.readSnapshot.bind(grant), readChanges: grant.readChanges?.bind(grant),
  };
}

const equal = (a, b) => a.id === b.id && a.position === b.position &&
  a.cutoff_revision === b.cutoff_revision && a.observed_at === b.observed_at;

// A contiguous change position is independent of a row's revision. A late
// delivery can be the next position yet carry an older revision.
export async function ingestFeed({
  feed, target, sourceId, workspace, version, from, limit, control, apply,
}) {
  if (feed?.complete !== true || feed.source_id !== sourceId || feed.workspace_id !== workspace ||
      feed.version !== version || feed.cutoff_revision !== target.cutoff_revision ||
      feed.snapshot_id !== target.id || feed.position !== target.position || !uint(feed.row_count)) return false;
  if (from && (feed.after !== from.position || feed.from_snapshot_id !== from.id ||
      feed.row_count !== target.position - from.position)) return false;
  if (!from && (Object.hasOwn(feed, 'after') || Object.hasOwn(feed, 'from_snapshot_id'))) return false;
  check(feed.row_count <= BigInt(limit), 'LIMIT_EXCEEDED');
  const expected = Number(feed.row_count);
  let count = 0;
  async function page(rows) {
    if (!Array.isArray(rows) || count + rows.length > expected) return false;
    for (const event of rows) {
      if (from && event?.position !== from.position + BigInt(count + 1)) return false;
      apply(event);
      if (++count % 256 === 0) await setImmediate();
      control.active();
    }
    return true;
  }
  if (Array.isArray(feed.rows)) return await page(feed.rows) && count === expected;
  const pages = feed.rows?.[Symbol.asyncIterator]?.();
  if (!pages) return false;
  let done = false;
  try {
    while (!done) {
      const next = await control.wait(() => pages.next());
      done = next.done;
      if (!done && (!next.value?.length || !await page(next.value))) return false;
    }
    return count === expected;
  } finally {
    if (!done && pages.return) {
      // Release a shared source cursor before fallback. On cancellation a
      // non-cooperative iterator must not keep the writer transaction open.
      const released = Promise.resolve().then(() => pages.return());
      void released.catch(() => {});
      if (!control.signal.aborted) await control.wait(() => released);
    }
  }
}

export function deadline(signal, timeout) {
  check(!signal?.aborted, 'CANCELLED');
  const controller = new AbortController();
  const expires = performance.now() + timeout;
  const timeoutReached = () => controller.abort(new AnalysisError('TIMEOUT'));
  const cancel = () => controller.abort(new AnalysisError('CANCELLED'));
  const caller = signal && addAbortListener(signal, cancel);
  const timer = setTimeout(timeoutReached, timeout);
  function active() {
    if (performance.now() >= expires) timeoutReached();
    controller.signal.throwIfAborted();
  }
  return {
    signal: controller.signal, active,
    async wait(callback, code = 'EXECUTION_FAILED') {
      active();
      const { promise, reject } = Promise.withResolvers();
      const pending = addAbortListener(controller.signal, () => reject(controller.signal.reason));
      try {
        const result = await Promise.race([promise, Promise.resolve().then(() => {
          active();
          return callback();
        })]);
        active();
        return result;
      } catch {
        active();
        throw new AnalysisError(code);
      } finally {
        pending[Symbol.dispose]();
      }
    },
    stop() {
      clearTimeout(timer);
      caller?.[Symbol.dispose]();
    },
  };
}

function finalized(plan, groups) {
  if (!groups.size && (plan.rollup || !plan.group_by.length)) {
    const record = Object.fromEntries(plan.group_by.map(key => [key, null]));
    const level = (1 << plan.group_by.length) - 1;
    if (plan.rollup) record.grouping_id = String(level);
    groups.set('', { record, level, wins: 0n, runs: 0n });
  }
  return finalize(plan, groups, 2);
}

function report(plan, access, groups, method, verified = false) {
  const result = {
    plan, method, ...(verified ? { verified: true } : {}),
    source: access.source, position: String(access.snapshot.position),
    metric_versions: Object.fromEntries(plan.metrics.map(name => [name, agentRuns.metrics[name].version])),
    exact: true, rows: finalized(plan, groups),
  };
  check(Buffer.byteLength(JSON.stringify(result)) <= access.maxBytes, 'LIMIT_EXCEEDED');
  return result;
}

const ingestRun = (store, plan, access, feed, from, limit, control) => ingestFeed({
  feed, target: access.snapshot, sourceId: access.sourceId, workspace: access.workspace,
  version: agentRuns.version, from, limit, control,
  apply: event => apply(store, plan, access, event),
});

export async function executeMaterialization(
  store, plan, authorize, operation, maxEvents, verifyEvery, verifyCount, control, hooks,
) {
  const grant = async () => hooks.grant(plan, await control.wait(
    () => authorize(plan, control.signal, operation), 'ACCESS_DENIED'));
  const access = await grant();
  const { scope, snapshot } = access;
  control.active();
  store.begin(operation === 'refresh');
  const head = store.head();
  let from;
  if (head?.scope === scope) {
    from = Object.freeze({
      id: head.snapshot_id, observed_at: head.observed_at,
      cutoff_revision: head.cutoff_revision, position: head.position,
    });
    const current = equal(from, snapshot);
    const { groups, proof } = store.groups(plan, scope, from, current ? access.maxBytes : undefined, access);
    check(proof === head.proof, 'INVALID_RESULT');
    if (current) return { result: hooks.report(plan, access, groups, 'current'), publication: null };
    check(snapshot.id !== from.id && snapshot.position >= from.position &&
      snapshot.cutoff_revision >= from.cutoff_revision, invalid);
  }
  check(operation === 'refresh', incomplete);

  let incremental = false;
  if (from && snapshot.position > from.position && access.readChanges) {
    const changes = await control.wait(() => access.readChanges(from, control.signal));
    store.stageChanges();
    incremental = await hooks.ingest(store, plan, access, changes, from, maxEvents, control);
    if (!incremental) store.discardChanges();
  }
  let groups;
  let proof;
  let verified = false;
  if (incremental) {
    ({ groups, proof } = store.groups(plan, scope, snapshot, access.maxBytes, access));
    if (verifyEvery > 0 && verifyCount + 1 >= verifyEvery) {
      // Compare the incremental result with a full rebuild from the
      // authoritative snapshot inside the same transaction.
      const full = await control.wait(() => access.readSnapshot(control.signal));
      check(full?.source_id === access.sourceId && full.workspace_id === access.workspace &&
        full.snapshot_id === snapshot.id && full.cutoff_revision === snapshot.cutoff_revision &&
        full.position === snapshot.position, incomplete);
      if (from) store.preserveHistory();
      store.clear();
      check(await hooks.ingest(store, plan, access, full, null, maxEvents, control), incomplete);
      if (from) store.verifyHistory();
      const rebuilt = store.groups(plan, scope, snapshot, access.maxBytes, access);
      const expected = JSON.stringify(hooks.finalized(plan, groups));
      const actual = JSON.stringify(hooks.finalized(plan, rebuilt.groups));
      check(proof === rebuilt.proof && expected === actual, 'INVALID_RESULT');
      ({ groups, proof } = rebuilt);
      verified = true;
    }
  } else {
    // Compare the rebuild against the committed history only. A partial
    // change feed or a different authorization scope cannot establish it.
    const full = await control.wait(() => access.readSnapshot(control.signal));
    if (from) store.preserveHistory();
    store.clear();
    check(await hooks.ingest(store, plan, access, full, null, maxEvents, control), incomplete);
    if (from) store.verifyHistory();
    ({ groups, proof } = store.groups(plan, scope, snapshot, access.maxBytes, access));
  }
  const result = hooks.report(plan, access, groups, incremental ? 'incremental' : 'snapshot', verified);
  const confirmed = await grant();
  check(confirmed.scope === scope, 'ACCESS_DENIED');
  check(equal(confirmed.snapshot, snapshot), incomplete);
  check(Buffer.byteLength(JSON.stringify(result)) <= confirmed.maxBytes, 'LIMIT_EXCEEDED');
  store.publish(scope, snapshot, proof);
  return {
    result,
    publication: incremental ? (verified ? 'verified' : 'incremental') : 'snapshot',
  };
}

export function createMaterializationHandle({ store, plan, authorize, maxEvents, verifyEvery, execute }) {
  let active = false;
  let closed = false;
  let incrementalSinceCheck = 0;
  const available = () => {
    check(!closed, 'EXECUTION_FAILED');
    check(!active, 'OWNER_BUSY');
  };
  async function run(operation, signal) {
    available();
    const control = deadline(signal, plan.budget.timeout_ms);
    active = true;
    try {
      const { result, publication } = await execute(store, plan, authorize, operation,
        maxEvents, verifyEvery, incrementalSinceCheck, control);
      control.active();
      store.commit();
      if (publication === 'verified' || publication === 'snapshot') incrementalSinceCheck = 0;
      else if (publication === 'incremental') incrementalSinceCheck++;
      return result;
    } catch (error) {
      store.rollback();
      throw sanitized(error);
    } finally {
      control.stop();
      active = false;
    }
  }
  return Object.freeze({
    read: signal => run('read', signal),
    refresh: signal => run('refresh', signal),
    clear() {
      available();
      try {
        store.begin(true);
        store.clear();
        store.commit();
        incrementalSinceCheck = 0;
      } catch (error) {
        store.rollback();
        throw sanitized(error);
      }
    },
    close() {
      if (closed) return;
      available();
      store.close();
      closed = true;
    },
  });
}

const runHooks = { grant: grantFor, ingest: ingestRun, finalized, report };

/** Open private derived state for one authorized agent_runs chart at a time. */
export async function openRunMaterialization({
  filename, request, authorize, max_storage_bytes = 64 * 1024 * 1024, max_events = 1_000_000,
  verify_every = 0,
}) {
  const plan = validate(request);
  check(typeof authorize === 'function', 'ACCESS_DENIED');
  check(Number.isSafeInteger(max_events) && max_events > 0);
  check(Number.isSafeInteger(verify_every) && verify_every >= 0);
  const store = await openStore(filename, max_storage_bytes);
  return createMaterializationHandle({
    store, plan, authorize, maxEvents: max_events, verifyEvery: verify_every,
    execute: (s, p, a, operation, me, ve, vc, control) =>
      executeMaterialization(s, p, a, operation, me, ve, vc, control, runHooks),
  });
}
