// Licensed under the Apache License, Version 2.0.

import { addAbortListener } from 'node:events';
import { AnalysisError, check, fields, identifier } from './contract.mjs';

const maxSessions = 16;
const maxRetainedBytes = 4 * 1024 * 1024;
const retentionMs = 5 * 60 * 1000;
const published = new Set(['completed', 'partial']);
const terminal = new Set([...published, 'failed', 'cancelled']);

function statusOf(session) {
  const { session_id, status, budget_usage, error } = session;
  return { session_id, status, budget_usage, ...(error && { error }) };
}

/** Retain an opaque set of analysis results for one local policy and snapshot. */
export function createMcpAnalysisSessions(startAnalysis, maxResponseBytes, replayAnalysis, getEvidence) {
  const entries = new Map();
  const openings = new Map();
  let running;
  let retainedBytes = 0;
  let closed = false;

  function forget(entry) {
    if (entry.discarded) return;
    entry.discarded = true;
    if (running === entry) running = undefined;
    if (entries.get(entry.id) === entry) {
      entries.delete(entry.id);
      retainedBytes -= entry.bytes;
    }
    if (openings.get(entry.request) === entry) openings.delete(entry.request);
    entry.listener?.[Symbol.dispose]();
    clearTimeout(entry.timer);
    entry.controller.abort(new AnalysisError('CANCELLED'));
    entry.handle?.cancel();
  }

  function trim(keep) {
    while (entries.size > maxSessions || retainedBytes > maxRetainedBytes) {
      const old = [...entries.values()].find(entry => entry !== keep && entry.result);
      if (!old) return;
      forget(old);
    }
  }

  function settled(entry, result) {
    if (entry.discarded || entry.result) return;
    let bytes;
    try {
      if (!terminal.has(result.status)) throw new AnalysisError('INVALID_RESULT');
      if (result.status === 'cancelled' || result.status === 'failed') result = statusOf(result);
      bytes = Buffer.byteLength(JSON.stringify(result));
      if (bytes > Math.min(maxResponseBytes, maxRetainedBytes)) {
        result = { ...statusOf(result), status: 'failed', error: 'LIMIT_EXCEEDED' };
        bytes = Buffer.byteLength(JSON.stringify(result));
        check(bytes <= maxRetainedBytes);
      }
    } catch {
      forget(entry);
      return;
    }
    if (running === entry) running = undefined;
    entry.handle = undefined;
    entry.result = result;
    entry.bytes = bytes;
    if (entries.has(entry.id)) retainedBytes += bytes;
    trim(entry);
    entry.expires = performance.now() + retentionMs;
    entry.timer = setTimeout(() => forget(entry), retentionMs);
    entry.timer.unref();
  }

  function current(entry) {
    if (entry.result) return entry.result;
    const state = entry.handle.getStatus();
    if (!terminal.has(state.status)) return statusOf(state);
    // The SDK may publish a terminal state just before its promise reaction.
    settled(entry, state);
    check(entry.result, 'INVALID_RESULT');
    return entry.result;
  }

  function retained(entry) {
    if (entry?.result && performance.now() >= entry.expires) forget(entry);
    return entry && !entry.discarded;
  }

  function find(args, evidence = false, error = 'UNKNOWN_SESSION') {
    fields(args, evidence ? ['session_id', 'evidence_id'] : ['session_id']);
    check(identifier(args.session_id) && (!evidence || identifier(args.evidence_id)));
    const entry = entries.get(args.session_id);
    check(retained(entry), error);
    return entry;
  }

  async function open(request, start, source) {
    check(!closed && !request?.aborted, 'CANCELLED');
    check(!running && !openings.size, 'OWNER_BUSY');
    const entry = { request, controller: new AbortController(), bytes: 0 };
    running = entry;
    openings.set(request, entry);
    if (request) entry.listener = addAbortListener(request, () => forget(entry));
    try {
      const handle = await start(entry.controller.signal);
      void handle.result.then(result => settled(entry, result), () => {
        if (entry.discarded) return;
        const state = handle.getStatus();
        settled(entry, terminal.has(state.status) ? state
          : { ...statusOf(state), status: 'failed', error: 'EXECUTION_FAILED' });
      }).catch(() => forget(entry));
      if (entry.discarded) {
        handle.cancel();
        check(false, 'CANCELLED');
      }
      entry.handle = handle;
      if (source) check(retained(source), 'REPLAY_UNAVAILABLE');
      check(identifier(handle.id) && !entries.has(handle.id), 'INVALID_RESULT');
      entry.id = handle.id;
      return statusOf(current(entry));
    } catch (error) {
      forget(entry);
      throw error;
    }
  }

  async function authorizedEvidence(entry, session, evidence, request) {
    function active() {
      check(!closed && !request?.aborted, 'CANCELLED');
      check(retained(entry), 'UNKNOWN_SESSION');
    }
    active();
    const signal = request ? AbortSignal.any([request, entry.controller.signal]) : entry.controller.signal;
    const stopped = Promise.withResolvers();
    const listener = addAbortListener(signal, () => stopped.reject(signal.reason));
    try {
      const verified = await Promise.race([Promise.resolve().then(() => {
        active();
        return getEvidence(session, evidence.evidence_id, signal);
      }), stopped.promise]);
      check(verified === evidence, 'INVALID_RESULT');
      return { session_id: entry.id, evidence };
    } finally {
      listener[Symbol.dispose]();
      active();
    }
  }

  return {
    start(args, request) {
      return open(request, signal => startAnalysis(args, signal));
    },
    async replay(args, request) {
      check(!closed && !request?.aborted, 'CANCELLED');
      const source = find(args, false, 'REPLAY_UNAVAILABLE');
      check(typeof replayAnalysis === 'function', 'REPLAY_UNAVAILABLE');
      const session = current(source);
      check(published.has(session.status) && session.result, 'REPLAY_UNAVAILABLE');
      return open(request, signal => replayAnalysis(session, signal), source);
    },
    // Keep a start only if the transport can return its identifier.
    finishStart(request, delivered) {
      const entry = openings.get(request);
      if (!entry) return;
      if (!delivered || request?.aborted || !entry.id) {
        forget(entry);
        return;
      }
      openings.delete(request);
      entry.listener?.[Symbol.dispose]();
      entries.set(entry.id, entry);
      retainedBytes += entry.bytes;
      trim(entry);
    },
    status(args) {
      return statusOf(current(find(args)));
    },
    result(args) {
      return current(find(args));
    },
    cancel(args) {
      const entry = find(args);
      entry.handle?.cancel();
      return statusOf(current(entry));
    },
    evidence(args, request) {
      const entry = find(args, true);
      const session = current(entry);
      const records = published.has(session.status) && session.result?.evidence;
      const evidence = Array.isArray(records) && records.find(record => record.evidence_id === args.evidence_id);
      check(evidence, 'UNKNOWN_EVIDENCE');
      if (typeof getEvidence === 'function') return authorizedEvidence(entry, session, evidence, request);
      return { session_id: entry.id, evidence };
    },
    close() {
      closed = true;
      for (const entry of entries.values()) forget(entry);
      for (const entry of openings.values()) forget(entry);
    },
  };
}
