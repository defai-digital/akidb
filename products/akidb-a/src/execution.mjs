// Licensed under the Apache License, Version 2.0.

import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { AnalysisError, check } from './contract.mjs';
import { runManaged } from './runtime.mjs';

// Admission, authorization, all reads and serialization share the same deadline.
// The runtime publishes no cached results until the complete response passes.
export async function executePlan({ start, plan, host, operation, catalog, authorize, compute, publicPlan = plan,
  reuse = true, assemble }) {
  check(typeof host?.authorize === 'function', 'ACCESS_DENIED');
  const caller = host.signal;
  check(!caller?.aborted, 'CANCELLED');
  const controller = new AbortController();
  const { signal } = controller;
  const cancel = () => controller.abort(new AnalysisError('CANCELLED'));
  const timeout = () => controller.abort(new AnalysisError('TIMEOUT'));
  const remaining = () => plan.budget.timeout_ms - (performance.now() - start);
  const active = () => {
    if (remaining() <= 0) timeout();
    signal.throwIfAborted();
  };
  // A spent budget cannot compete for a queue slot or an owner permit.
  active();
  const listener = caller && addAbortListener(caller, cancel);
  const timer = setTimeout(timeout, Math.max(1, Math.ceil(remaining())));
  // Builds write in the host transaction inside compute. Once its callback
  // finishes its statements and the host begins COMMIT, an abort must not
  // discard the receipt of a build that then commits. The call waits for the
  // commit for at most one more budget, so a host whose COMMIT never settles
  // still ends with the abort reason.
  let commitStarted = false;
  let committed = false;
  let commitGrace;
  const stopped = new Promise((_, reject) =>
    signal.addEventListener('abort', () => {
      if (operation === 'build' && commitStarted) {
        commitGrace = setTimeout(() => reject(signal.reason), plan.budget.timeout_ms);
      } else {
        reject(signal.reason);
      }
    }, { once: true }));
  async function execute(runtime) {
    active();
    let grant;
    try {
      // A pending permit owns no database read. On cancellation, release
      // admission even if the host never resolves it. Once a read has
      // started the slot must instead drain with its owner.
      grant = await Promise.race([host.authorize(plan, signal, operation), stopped]);
    } catch {
      active();
      throw new AnalysisError('ACCESS_DENIED');
    }
    active();
    const access = authorize(plan, grant);
    // Builds validate and write inside their own transaction. They still use
    // runtime admission, while result and snapshot reuse apply to reads.
    if (operation !== 'build' && reuse) runtime?.prepare(access, plan, grant, operation, catalog);
    async function read({ sql, bindings, meaning }) {
      active();
      let raw;
      try {
        raw = await access.read(sql, bindings, signal, ...(access.reused ? [meaning] : []));
      } catch (error) {
        active();
        if (error?.code === 'DEADLINE') throw new AnalysisError('TIMEOUT');
        if (error?.code === 'CANCELLED') throw new AnalysisError('CANCELLED');
        if (error?.code === 'BUSY' || error?.code === 'OWNER_BUSY') throw new AnalysisError('OWNER_BUSY');
        if (error?.code === 'CAPACITY') throw new AnalysisError('LIMIT_EXCEEDED');
        throw new AnalysisError('EXECUTION_FAILED');
      }
      active();
      return raw;
    }
    const payload = await compute(access, read, signal, stopped,
      operation === 'build' ? {
        beginCommit() { commitStarted = true; },
        markCommitted() { committed = true; },
      } : undefined);
    const result = {
      query_id: randomUUID(), plan: publicPlan, source: access.source,
      exact: true, cache: runtime?.cache ?? 'disabled', evidence: [], ...payload,
      elapsed_ms: performance.now() - start,
    };
    const response = assemble ? assemble(result, access) : result;
    check(Buffer.byteLength(JSON.stringify(response)) <= access.maxBytes, 'LIMIT_EXCEEDED');
    if (!committed) active();
    return response;
  }
  try {
    return await Promise.race([runManaged(host, signal, execute, () => committed), stopped]);
  } finally {
    clearTimeout(timer);
    clearTimeout(commitGrace);
    listener?.[Symbol.dispose]();
  }
}
