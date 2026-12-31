// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { checkObservation, date } from '../../src/contract.mjs';
import { runB2 } from './tools-b2.mjs';
import { runB3 } from './tools-b3.mjs';

const aggregate = {
  aggregate: '1 query. Fields tool, window (baseline or assessment), by (dimension names array, [] for total). Returns rows for the goal metric.',
};
export const tools = {
  B2: aggregate,
  B3: {
    ...aggregate,
    compare: '2 queries. Fields tool, by. Diagnosis only. Returns metrics with previous, current and difference.',
    explain: '4 queries. Fields tool, by (one or more dimensions). Count and sum diagnosis only. Returns totals and contributions with key, before, after and difference.',
    profile: '1 query. Fields tool, window, by (a single allowed dimension in an array). Quality only. Returns row_count, missing, distinct and frequencies.',
  },
};

function validPeriod(period) {
  return date(period?.start) && date(period.end_exclusive) && period.start < period.end_exclusive;
}

// Both workflows enforce the same policy, even if the model ignores the
// available scope. Never forward a snapshot identifier or a row predicate.
function permission(goal, grant) {
  if (!Array.isArray(grant?.metrics) || !Array.isArray(grant.dimensions) || !grant.metrics.includes(goal.metric) ||
      (goal.allowed_dimensions ?? []).some(d => !grant.dimensions.includes(d)) ||
      (goal.time_dimension && !grant.dimensions.includes(goal.time_dimension))) return 'ACCESS_DENIED';
  const { snapshot } = grant;
  const coverage = snapshot?.coverage;
  const periods = [goal.baseline_period, goal.period];
  if (snapshot?.complete !== true || !validPeriod(coverage) || !periods.every(validPeriod)) return 'COVERAGE_UNKNOWN';
  try { checkObservation(snapshot.observed_at); }
  catch { return 'COVERAGE_UNKNOWN'; }
  if (periods.some(p => p.start < coverage.start || p.end_exclusive > coverage.end_exclusive)) return 'OUTSIDE_COVERAGE';
  if (periods.some(p => snapshot.observed_at.slice(0, 10) < p.end_exclusive)) return 'SNAPSHOT_BEFORE_ASSESSMENT_END';
  if (goal.metric === 'unit_price' && !grant.allow_ratio_contributions) return 'RATIO_CONTRIBUTIONS_NOT_AUTHORIZED';
}

function parse(text) {
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 1) return value;
  } catch { /* Malformed output consumes the same budget as a successful turn. */ }
  return {};
}

const actionErrors = new Set(['INVALID_REQUEST', 'ACCESS_DENIED', 'INVALID_GRAIN', 'UNKNOWN_DIMENSION',
  'UNKNOWN_METRIC', 'UNSUPPORTED_METRIC', 'LIMIT_EXCEEDED', 'TIMEOUT', 'CANCELLED']);
export const generation = { max_turns: 4, max_calls: 16, calls_per_turn: 8, max_output_per_turn: 3072 };
const { max_turns: maxTurns, max_calls: maxCalls, max_output_per_turn, calls_per_turn } = generation;

/** The model sees only the challenge, authorized aggregates and typed errors. */
export async function workflow({ task, group, prompt, profile, grant, legacy, read, generate }) {
  const start = performance.now();
  const deadline = Date.now() + profile.timeout_ms;
  const signal = AbortSignal.timeout(profile.timeout_ms);
  const { goal, metric, max_queries } = task;
  const blocked = permission(goal, grant);
  const turns = [];
  const started_at = new Date().toISOString();
  let tool_ms = 0;
  const measures = { queries: 0, tool_calls: 0, input_tokens: 0, output_tokens: 0 };
  const remaining = () => profile.max_tokens - measures.input_tokens - measures.output_tokens;
  const messages = [{ role: 'system', content: prompt }];
  function input(data) {
    messages.push({ role: 'user', content: JSON.stringify({ ...data, queries_left: max_queries - measures.queries,
      calls_left: maxCalls - measures.tool_calls, turns_left: maxTurns - turns.length }) });
  }
  input({ goal, metric, tools: tools[group], ...(blocked && { reads_blocked: blocked }) });
  const adapter = group === 'B2' ? runB2 : runB3;
  const expired = () => signal.aborted || performance.now() - start >= profile.timeout_ms;
  async function call(action) {
    measures.tool_calls++;
    if (blocked) return { error: blocked };
    if (typeof action?.tool !== 'string' || !Object.hasOwn(tools[group], action.tool)) return { error: 'INVALID_REQUEST' };
    const cost = action.tool === 'explain' ? 4 : action.tool === 'compare' ? 2 : 1;
    if (measures.queries + cost > max_queries) return { error: 'QUERY_BUDGET_LIMIT' };
    const owner = (sql, bindings, localSignal) => {
      assert.ok(measures.queries < max_queries);
      signal.throwIfAborted();
      measures.queries++;
      return read(sql, bindings, localSignal ? AbortSignal.any([signal, localSignal]) : signal);
    };
    try {
      return await adapter({ goal, grant, read: owner, signal, legacy }, action);
    } catch (error) {
      // A broken host or missing telemetry must stop collection. Only an
      // expected tool error may be returned as part of a model transcript.
      if (!actionErrors.has(error.code)) throw error;
      return { error: error.code };
    }
  }
  function finish(reason, answer = null) {
    return { reason, answer, started_at, tool_ms, turns, messages,
      measures: { ...measures, workflow_ms: performance.now() - start } };
  }
  for (let i = 0; i < maxTurns; i++) {
    if (expired()) return finish('timeout');
    if (remaining() <= 0) return finish('length');
    const before = performance.now();
    const response = await generate({ messages, max_tokens: remaining(), max_output: max_output_per_turn, deadline_ms: deadline });
    const { text, input_tokens, output_tokens, finish_reason } = response;
    const unsubmitted = text === '' && output_tokens === 0 && finish_reason === 'length';
    assert.ok(typeof text === 'string' && Number.isSafeInteger(input_tokens) &&
      (input_tokens > 0 || (input_tokens === 0 && unsubmitted)) &&
      Number.isSafeInteger(output_tokens) && output_tokens >= 0 && (text === '' || output_tokens > 0));
    measures.input_tokens += input_tokens;
    measures.output_tokens += output_tokens;
    turns.push({ input_tokens, output_tokens, finish_reason, model_ms: performance.now() - before });
    messages.push({ role: 'assistant', content: text });
    if (expired() || finish_reason === 'timeout') return finish('timeout');
    if (remaining() < 0 || output_tokens > max_output_per_turn || finish_reason !== 'stop') return finish('length');
    const result = parse(text);
    if (Object.hasOwn(result, 'answer')) return finish('answer', result.answer);
    if (i + 1 === maxTurns) break;
    const { calls } = result;
    if (!Array.isArray(calls) || !calls.length || calls.length > Math.min(calls_per_turn, maxCalls - measures.tool_calls)) {
      input({ error: 'Return only one JSON object with calls or answer. Respect the call limit.' });
      continue;
    }
    const results = [];
    for (const action of calls) {
      if (expired()) return finish('timeout');
      const callStarted = performance.now();
      results.push(await call(action));
      tool_ms += performance.now() - callStarted;
    }
    input({ results });
  }
  return finish('no_answer');
}
