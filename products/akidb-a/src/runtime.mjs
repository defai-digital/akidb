// Licensed under the Apache License, Version 2.0.

import { createHash } from 'node:crypto';
import { deserialize, serialize } from 'node:v8';
import { AnalysisError, check, fields, identifier } from './contract.mjs';

const managers = new WeakMap();

// The SDK calls this *inside* the original deadline. The permit check and
// result validation both run on cache hits. No global runtime or result cache.
export function runManaged(host, signal, execute, committed) {
  const manage = managers.get(host.authorize);
  return manage ? manage(signal, execute, committed) : execute();
}

// Preserve admission and reuse when internal code guards a host's authorization.
export function inheritRuntimeHost(owner, wrapped) {
  const manage = managers.get(owner.authorize);
  if (manage) managers.set(wrapped.authorize, manage);
  return wrapped;
}

const integer = n => Number.isSafeInteger(n) && n >= 0;
const reuseFields = ['principal_id', 'policy_version', 'source_version', 'data_revision'];
const cacheFormat = 3;

function dataField(object, key) {
  const field = Object.getOwnPropertyDescriptor(object, key);
  check(field && Object.hasOwn(field, 'value'), 'ACCESS_DENIED');
  return field.value;
}

// V8 may encode equal strings differently depending on their backing store.
// Identity and retirement must depend only on the typed values. Array index
// names and length preserve order and distinguish holes from undefined.
export function canonical(value) {
  if (value === null) return ['null'];
  const type = typeof value;
  if (type === 'object') {
    const array = Array.isArray(value);
    check(array || [Object.prototype, null].includes(Object.getPrototypeOf(value)), 'ACCESS_DENIED');
    const entries = Object.getOwnPropertyNames(value).sort()
      .map(key => [key, canonical(dataField(value, key))]);
    return [array ? 'array' : 'object', entries];
  }
  check(['string', 'bigint', 'number', 'boolean', 'undefined'].includes(type), 'ACCESS_DENIED');
  return [type, Object.is(value, -0) ? '-0' : String(value)];
}

export function digest(value) {
  try {
    return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
  } catch {
    throw new AnalysisError('ACCESS_DENIED');
  }
}

const models = new WeakMap();
export function modelDigest(model) {
  if (!models.has(model)) models.set(model, digest(model));
  return models.get(model);
}

// Remember which parts of an identified snapshot passed validation. Keep only
// the newest version of each scope. An older request still running after a
// change, eviction or clear validates for itself and leaves no record.
function checkStore(stats) {
  const limit = 256;
  const scopes = new Map();
  let retired = 0;
  function retire(key) {
    retired = Math.max(retired, scopes.get(key).ticket);
    scopes.delete(key);
  }
  return {
    clear(ticket) {
      scopes.clear();
      retired = Math.max(retired, ticket);
    },
    open(access, catalog, { principal_id, policy_version, source_version, data_revision }, ticket) {
      const { source, workspace, constraints, parts } = access;
      const scope = digest([workspace, source.dataset, principal_id, policy_version, constraints]);
      const version = digest([modelDigest(catalog), source.snapshot_id, source_version, data_revision]);
      let entry = scopes.get(scope);
      if (entry?.version !== version) {
        if (ticket <= (entry?.ticket ?? retired)) return;
        entry = { version, ticket, parts: new Set() };
      }
      entry.ticket = Math.max(entry.ticket, ticket);
      scopes.delete(scope);
      scopes.set(scope, entry);
      if (scopes.size > limit) retire(scopes.keys().next().value);
      const verified = new Set(parts.filter(part => entry.parts.has(part)));
      const passed = new Set();
      return {
        verified,
        pass() { for (const part of parts) if (!verified.has(part)) passed.add(part); },
        publish() {
          stats.checks += passed.size;
          stats.checks_reused += verified.size;
          if (scopes.get(scope) === entry) for (const part of passed) entry.parts.add(part);
        },
      };
    },
  };
}

// LRU over serialized rows. Retain a revision only while at least one
// entry or request refers to it. An older in-flight read cannot repopulate
// the cache after the host changes a correction or authorization version.
function cacheStore(budget, stats) {
  const checks = checkStore(stats);
  const entries = new Map();
  const revisions = new Map();
  let generation = 0;
  let admission = 0;
  let latestRetired = 0;
  function release(rev) {
    if (!rev.active && !rev.keys.size && revisions.get(rev.scope) === rev) {
      // An earlier authorization may still be pending. Keep one ticket
      // instead of retaining a record for every evicted or oversized scope.
      latestRetired = Math.max(latestRetired, rev.latest);
      revisions.delete(rev.scope);
    }
  }
  function remove(key) {
    const { rev, bytes } = entries.get(key);
    stats.cache_bytes -= bytes;
    entries.delete(key);
    rev.keys.delete(key);
    release(rev);
  }
  function acquire(scope, version, ticket) {
    let rev = revisions.get(scope);
    if (rev?.version !== version) {
      // Authorization calls may finish out of order. An earlier request
      // cannot supersede a different version confirmed by a later admission.
      if (ticket < (rev?.latest ?? latestRetired)) return;
      if (rev) for (const key of rev.keys) remove(key);
      rev = { scope, version, keys: new Set(), active: 0, latest: ticket };
      revisions.set(scope, rev);
    }
    rev.latest = Math.max(rev.latest, ticket);
    rev.active++;
    return rev;
  }
  function clear() {
    generation++;
    checks.clear(admission);
    revisions.clear();
    entries.clear();
    stats.cache_bytes = 0;
  }
  function session(signal) {
    const start = generation;
    const ticket = ++admission;
    const pending = new Map();
    let size = 0;
    let status = 'disabled';
    let rev;
    let snapshot;
    const current = () => rev && revisions.get(rev.scope) === rev;
    function prepare(access, plan, grant, operation, catalog) {
      if (!('reuse' in grant)) return;
      const scope = dataField(grant, 'reuse');
      if (scope === undefined) return;
      try {
        fields(scope, reuseFields);
        check(reuseFields.every(key => identifier(scope[key]) && scope[key].trim()));
      } catch {
        throw new AnalysisError('ACCESS_DENIED');
      }
      if (start !== generation) return;
      if (access.parts) {
        snapshot = checks.open(access, catalog, scope, ticket);
        access.checks = snapshot;
      }
      if (!budget) return;
      check(identifier(access.workspace) && access.source?.complete === true &&
        identifier(access.source.snapshot_id), 'INCOMPLETE_SOURCE');
      const { principal_id, policy_version, source_version, data_revision } = scope;
      const authorization = Object.fromEntries(Object.getOwnPropertyNames(grant)
        .filter(k => k !== 'read' && k !== 'reuse').map(k => [k, dataField(grant, k)]));
      const identity = digest([cacheFormat, operation, plan, catalog && modelDigest(catalog), access.source,
        access.workspace, access.cutoff, authorization, scope]);
      rev = acquire(digest([access.workspace, access.source.dataset, principal_id]),
        digest([policy_version, source_version, data_revision]), ticket);
      if (!rev) return;
      const original = access.read;
      // The text varies with the checks already passed. Its meaning does not.
      access.reused = true;
      access.read = async (sql, bindings, abort, meaning = sql) => {
        abort.throwIfAborted();
        const key = digest([identity, meaning, bindings]);
        const cached = current() && entries.get(key);
        if (cached) {
          entries.delete(key);
          entries.set(key, cached);
          stats.hits++;
          if (status === 'disabled') status = 'hit';
          return deserialize(cached.data);
        }
        status = 'miss';
        stats.misses++;
        const rows = await original(sql, bindings, abort);
        abort.throwIfAborted();
        if (current() && size <= budget) {
          const data = serialize(rows);
          // Count all three hex digests per entry, even if shared.
          const bytes = key.length + rev.scope.length + rev.version.length + data.length;
          size += bytes;
          if (size <= budget) pending.set(key, { rev, data, bytes });
          else pending.clear();
        }
        return rows;
      };
    }
    return {
      get cache() { return status; },
      prepare,
      publish(committed = false) {
        if (!committed) signal.throwIfAborted();
        snapshot?.publish();
        if (!current()) return;
        for (const [key, entry] of pending) {
          if (entries.has(key)) remove(key);
          while (stats.cache_bytes + entry.bytes > budget) {
            remove(entries.keys().next().value);
            stats.evictions++;
          }
          entries.set(key, entry);
          rev.keys.add(key);
          stats.cache_bytes += entry.bytes;
        }
      },
      release() {
        if (!rev) return;
        rev.active--;
        release(rev);
      },
    };
  }
  return { clear, session, count: () => entries.size };
}

/** Share a bounded admission queue and an optional private cache across SDK calls. */
export function createAnalyticsRuntime(options = {}) {
  fields(options, [], ['max_concurrent', 'max_queued', 'cache_bytes']);
  const { max_concurrent = 1, max_queued = 0, cache_bytes = 0 } = options;
  check(integer(max_concurrent) && max_concurrent > 0 && integer(max_queued) && integer(cache_bytes));
  const queue = new Set();
  const stats = {
    active: 0, completed: 0, failed: 0, refused: 0, cancelled: 0, timed_out: 0,
    hits: 0, misses: 0, evictions: 0, cache_bytes: 0, queue_wait_ms: 0,
    peak_active: 0, peak_queued: 0, checks: 0, checks_reused: 0,
  };
  const cache = cacheStore(cache_bytes, stats);
  let state = 'ready';
  const drained = Promise.withResolvers();
  function advance() {
    if (queue.size) queue.values().next().value();
    else if (!stats.active && state === 'draining') {
      state = 'closed';
      cache.clear();
      drained.resolve();
    }
  }
  function record(error) {
    if (error?.code === 'CANCELLED') stats.cancelled++;
    else if (error?.code === 'TIMEOUT') stats.timed_out++;
    else stats.failed++;
  }
  function manage(signal, execute, committed) {
    if (state !== 'ready' || (stats.active >= max_concurrent && queue.size >= max_queued)) {
      stats.refused++;
      return Promise.reject(new AnalysisError('OWNER_BUSY'));
    }
    const queuedAt = performance.now();
    return new Promise((resolve, reject) => {
      function abort() {
        queue.delete(run);
        record(signal.reason);
        reject(signal.reason);
      }
      async function run() {
        if (queue.delete(run)) stats.queue_wait_ms += performance.now() - queuedAt;
        signal.removeEventListener('abort', abort);
        stats.active++;
        stats.peak_active = Math.max(stats.peak_active, stats.active);
        const session = cache.session(signal);
        try {
          const result = await execute(session);
          session.publish(committed?.() === true);
          stats.completed++;
          resolve(result);
        } catch (error) {
          // A denied or unavailable snapshot carries no trusted scope for
          // targeted invalidation. Drop all retained results conservatively.
          if (error?.code === 'ACCESS_DENIED' || error?.code === 'INCOMPLETE_SOURCE' ||
              error?.code === 'INVALID_SOURCE') cache.clear();
          record(error);
          reject(error);
        } finally {
          session.release();
          stats.active--;
          advance();
        }
      }
      if (signal.aborted) abort();
      else if (stats.active < max_concurrent) void run();
      else {
        queue.add(run);
        stats.peak_queued = Math.max(stats.peak_queued, queue.size);
        signal.addEventListener('abort', abort, { once: true });
      }
    });
  }
  return Object.freeze({
    host(owner) {
      check(typeof owner?.authorize === 'function' && !managers.has(owner.authorize));
      const authorize = owner.authorize.bind(owner);
      managers.set(authorize, manage);
      return Object.create(owner, {
        authorize: { value: authorize, enumerable: true },
        signal: { get: () => owner.signal, enumerable: true },
        // A class-based policy may read private state through its accessors
        // or methods. Preserve the owner as receiver for both authorities.
        ...('authorizeEvidence' in owner && {
          max_gap_ms: { get: () => owner.max_gap_ms },
          authorizeEvidence: { get() {
            const method = owner.authorizeEvidence;
            return typeof method === 'function' ? method.bind(owner) : undefined;
          } },
        }),
      });
    },
    health: () => ({ state, queued: queue.size, cache_entries: cache.count(), ...stats }),
    clear: cache.clear,
    close() {
      if (state === 'ready') {
        state = 'draining';
        if (!stats.active) advance();
      }
      return drained.promise;
    },
  });
}
