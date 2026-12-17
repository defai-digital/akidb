// Licensed under the Apache License, Version 2.0.

import { addAbortListener } from 'node:events';
import { AnalysisError, check, fields, identifier } from './contract.mjs';

const maxSessions = 16;
const maxRetainedBytes = 4 * 1024 * 1024;
const retentionMs = 5 * 60 * 1000;
const terminal = new Set(['completed', 'partial', 'failed', 'cancelled']);

function statusOf(session) {
  const { session_id, status, budget_usage, error } = session;
  return { session_id, status, budget_usage, ...(error && { error }) };
}

/** Retain an opaque set of analysis results for one local policy and snapshot. */
export function createMcpAnalysisSessions(startAnalysis, maxResponseBytes) {
  const entries = new Map();
  const openings = new Map();
  let running;
  let retainedBytes = 0;
  let closed = false;

  function forget(entry) {
    if (entry.discarded) return;
    entry.discarded = true;
    if (running === entry) running = undefined;
    if (entries.delete(entry.id)) retainedBytes -= entry.bytes;
    openings.delete(entry.request);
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

  function find(args, evidence = false) {
    fields(args, evidence ? ['session_id', 'evidence_id'] : ['session_id']);
    check(identifier(args.session_id) && (!evidence || identifier(args.evidence_id)));
    const entry = entries.get(args.session_id);
    if (entry?.result && performance.now() >= entry.expires) forget(entry);
    check(entry && !entry.discarded, 'UNKNOWN_SESSION');
    return entry;
  }

  return {
    async start(args, request) {
      check(!closed && !request.aborted, 'CANCELLED');
      check(!running && !openings.size, 'OWNER_BUSY');
      const entry = { request, controller: new AbortController(), bytes: 0 };
      running = entry;
      openings.set(request, entry);
      entry.listener = addAbortListener(request, () => forget(entry));
      try {
        const handle = await startAnalysis(args, entry.controller.signal);
        if (entry.discarded) {
          handle.cancel();
          check(false, 'CANCELLED');
        }
        entry.id = handle.id;
        entry.handle = handle;
        void handle.result.then(result => settled(entry, result), () => {
          const state = handle.getStatus();
          settled(entry, terminal.has(state.status) ? state
            : { ...statusOf(state), status: 'failed', error: 'EXECUTION_FAILED' });
        }).catch(() => forget(entry));
        return statusOf(current(entry));
      } catch (error) {
        forget(entry);
        throw error;
      }
    },
    // Keep a start only if the transport can return its identifier.
    finishStart(request, delivered) {
      const entry = openings.get(request);
      if (!entry) return;
      if (!delivered || request.aborted) {
        forget(entry);
        return;
      }
      openings.delete(request);
      entry.listener[Symbol.dispose]();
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
    evidence(args) {
      const entry = find(args, true);
      const published = current(entry).result?.evidence;
      const evidence = Array.isArray(published) && published.find(record => record.evidence_id === args.evidence_id);
      check(evidence, 'UNKNOWN_EVIDENCE');
      return { session_id: entry.id, evidence };
    },
    close() {
      closed = true;
      for (const entry of entries.values()) forget(entry);
      for (const entry of openings.values()) forget(entry);
    },
  };
}
