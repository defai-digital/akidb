// Licensed under the Apache License, Version 2.0.

import test from 'node:test';
import assert from 'node:assert/strict';
import { pairedCost, replayTrace } from './audit.mjs';
import { cases, definition, policy } from '../verified-fixtures.mjs';
import { sourceDigests } from './run.mjs';
import { workflow } from './workflow.mjs';

const MAX = Number.MAX_SAFE_INTEGER;
const cost = (queries, scanned_bytes, workflow_ms) => ({ queries, scanned_bytes, workflow_ms });
const pair = (baseline, candidate, bothCorrectAndInBudget = true) => ({ baseline, candidate, bothCorrectAndInBudget });
const empty = { count: 0,
  queries: { baseline: 0, candidate: 0 }, scanned_bytes: { baseline: 0, candidate: 0 }, workflow_ms: { baseline: 0, candidate: 0 },
  query_saving: null, query_wins: 0, query_ties: 0, query_losses: 0 };

test('the preview runtime additionally fingerprints the frozen preview source', () => {
  const legacy = sourceDigests();
  const { '../preview-fixtures.mjs': preview, ...shared } = sourceDigests(true);
  assert.match(preview, /^[a-f0-9]{64}$/);
  assert.notEqual(preview, legacy['../verified-fixtures.mjs']);
  assert.deepEqual(shared, legacy);
});

test('empty input yields zeroed subsets and null saving', () => {
  assert.deepEqual(pairedCost([]), { all: empty, both_correct_and_in_budget: empty });
});

test('splits all pairs from correct-and-in-budget pairs and counts wins, ties and losses', () => {
  const pairs = [
    pair(cost(12, 100, 1.5), cost(3, 30, 1.25)),
    pair(cost(4, 40, 0.25), cost(4, 40, 0.25)),
    pair(cost(4, 40, 0.125), cost(8, 80, 0.75)),
    pair(cost(10, 100, 3.5), cost(1, 10, 0.5), false),
    pair(cost(2, 20, 1.25), cost(4, 40, 2.5), false),
  ];
  const r = pairedCost(pairs);
  assert.deepEqual(r.all, {
    count: 5, queries: { baseline: 32, candidate: 20 }, scanned_bytes: { baseline: 300, candidate: 200 },
    workflow_ms: { baseline: 6.625, candidate: 5.25 }, query_saving: 0.375, query_wins: 2, query_ties: 1, query_losses: 2,
  });
  assert.deepEqual(r.both_correct_and_in_budget, {
    count: 3, queries: { baseline: 20, candidate: 15 }, scanned_bytes: { baseline: 180, candidate: 150 },
    workflow_ms: { baseline: 1.875, candidate: 2.25 }, query_saving: 0.25, query_wins: 1, query_ties: 1, query_losses: 1,
  });
});

test('invalid pairs alone leave the correct subset empty with null saving', () => {
  const r = pairedCost([pair(cost(24, 1000, 10), cost(4, 40, 0.5), false),
    pair(cost(8, 500, 5), cost(4, 20, 0.25), false)]);
  assert.deepEqual(r.both_correct_and_in_budget, empty);
  assert.deepEqual(r.all, {
    count: 2, queries: { baseline: 32, candidate: 8 }, scanned_bytes: { baseline: 1500, candidate: 60 },
    workflow_ms: { baseline: 15, candidate: 0.75 }, query_saving: 0.75, query_wins: 2, query_ties: 0, query_losses: 0,
  });
});

test('handles zero metrics, zero baseline queries and floating point costs', () => {
  const z = pairedCost([pair(cost(0, 0, 0.125), cost(0, 0, 0.125)),
    pair(cost(0, 5, 0.5), cost(3, 0, 0.25))]);
  assert.deepEqual(z.all, {
    count: 2, queries: { baseline: 0, candidate: 3 }, scanned_bytes: { baseline: 5, candidate: 0 },
    workflow_ms: { baseline: 0.625, candidate: 0.375 }, query_saving: null, query_wins: 0, query_ties: 1, query_losses: 1,
  });
  assert.deepEqual(z.both_correct_and_in_budget, z.all);
  const f = pairedCost([pair(cost(5, 1, 0.1), cost(2, 1, 0.2)),
    pair(cost(3, 1, 0.2), cost(1, 1, 0.1))]);
  assert.deepEqual({ queries: f.all.queries, scanned_bytes: f.all.scanned_bytes },
    { queries: { baseline: 8, candidate: 3 }, scanned_bytes: { baseline: 2, candidate: 2 } });
  assert.ok(Math.abs(f.all.workflow_ms.baseline - 0.3) < 1e-12);
  assert.ok(Math.abs(f.all.workflow_ms.candidate - 0.3) < 1e-12);
  assert.equal(f.all.query_saving, 0.625);
  assert.deepEqual([f.all.query_wins, f.all.query_ties, f.all.query_losses], [2, 0, 0]);
});

test('rejects invalid metrics on either side', () => {
  const bad = [
    [cost(-1, 0, 1), cost(0, 0, 1)], [cost(1, 0, 1), cost(1.5, 0, 1)], [cost(1, 0, 1), cost(MAX + 1, 0, 1)],
    [cost(1, -1, 1), cost(1, 0, 1)], [cost(1, 0, 1), cost(1, 2.5, 1)], [cost(1, 0, 0), cost(1, 0, 1)],
    [cost(1, 0, 1), cost(1, 0, -0.5)], [cost(1, 0, NaN), cost(1, 0, 1)], [cost(1, 0, 1), cost(1, 0, Infinity)],
    [cost(1, 0, 1), cost(1, 0, -Infinity)], [cost('1', 0, 1), cost(1, 0, 1)], [cost(1, 0, 1), cost(1, '0', 1)],
  ];
  for (const [baseline, candidate] of bad) assert.throws(() => pairedCost([pair(baseline, candidate)]), Error);
});

test('rejects overflow on either side and non-boolean cohort labels', () => {
  const one = cost(1, 0, 1);
  for (const huge of [cost(MAX, 0, 1), cost(0, MAX, 1), cost(0, 0, Number.MAX_VALUE)]) {
    for (const row of [pair(huge, one), pair(one, huge)]) assert.throws(() => pairedCost([row, row]));
  }
  assert.throws(() => pairedCost([pair(one, one, 'false')]));
});

test('replay reconstructs the transcript and rejects changes to results, reads, slots or charges', async () => {
  const { goal, grant } = cases.find(entry => entry.id === 'orders-1');
  const task = { goal, metric: definition.metrics[goal.metric], task_id: 'test', max_queries: 40 };
  const context = { task, group: 'B2', prompt: 'test', grant: { ...policy, ...grant },
    profile: { max_tokens: 256, timeout_ms: 5000 },
    read: async () => [{ valid_grain: true, present: true, aggregate_value: '41' }] };
  const action = { tool: 'aggregate', window: 'baseline', by: [] };
  const replies = [{ calls: [action] }, { answer: { status: 'test' } }];
  const value = await workflow({ ...context, generate: async () => ({
    text: JSON.stringify(replies.shift()), input_tokens: 40, output_tokens: 12, finish_reason: 'stop',
  }) });
  const scan = { query_id: '8', complete: true, spill_bytes: 0, rows_scanned: 9, physical_read_bytes: 5 };
  const trace = { ...value, group: 'B2', task_id: task.task_id, scans: [scan], rows_scanned: 9,
    measures: { ...value.measures, scanned_bytes: 5 } };
  assert.match(trace.messages[3].content, /"orders":"41"/);
  assert.ok(await replayTrace(context, trace) >= 0);
  const timeout = structuredClone(trace);
  timeout.reason = 'timeout';
  timeout.answer = null;
  await assert.rejects(replayTrace({ ...context, read: assert.fail }, timeout), /UNRECORDED_TIMEOUT_BOUNDARY/);
  timeout.turns.at(-1).finish_reason = 'timeout';
  assert.ok(await replayTrace(context, timeout) >= 0);
  const over = structuredClone(trace);
  over.reason = 'length';
  over.answer = null;
  over.turns.at(-1).output_tokens = 3073;
  over.measures.output_tokens = 3085;
  assert.ok(await replayTrace({ ...context, profile: { ...context.profile, max_tokens: 24_576 } }, over) >= 0);
  await assert.rejects(replayTrace(context, { ...over, reason: 'answer', answer: trace.answer }));
  for (const mutate of [
    t => { t.group = 'B3'; }, t => { t.task_id = 'different'; }, t => { t.answer = null; },
    t => { t.messages[3].content = 'forged'; }, t => { t.messages[4].role = 'user'; },
    t => { t.turns[0].input_tokens++; }, t => { t.turns[0].finish_reason = 'other'; },
    t => { t.scans[0].physical_read_bytes--; }, t => { t.scans[0].complete = false; },
    t => { t.measures.queries++; }, t => { t.rows_scanned++; }, t => { t.tool_ms = -1; },
    t => { t.turns[0].model_ms += t.measures.workflow_ms + 10; }, t => { t.scans[0].spill_bytes = 1; },
  ]) {
    const altered = structuredClone(trace);
    mutate(altered);
    await assert.rejects(replayTrace(context, altered));
  }
});
