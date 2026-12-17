// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { limits, loadEngine, withFixture } from '../../test/support/duckdb.mjs';
import { cases, definition, policy, seedSql } from '../verified-fixtures.mjs';
import { withMeasuredRead } from './measured-read.mjs';
import { measure } from './run.mjs';
import { withLegacy } from './tools-b3.mjs';
import { workflow } from './workflow.mjs';

const engine = loadEngine();
const profile = { timeout_ms: 5000, max_tokens: 1000 };
const aggregate = { tool: 'aggregate', window: 'baseline', by: [] };
function setup(id = 'orders-1') {
  const { goal, grant, allow_ratio_contributions } = cases.find(entry => entry.id === id);
  return { task: { goal, metric: definition.metrics[goal.metric], max_queries: goal.budget?.max_queries ?? 40 },
    grant: { ...policy, ...grant, allow_ratio_contributions }, group: 'B2', profile, prompt: 'Synthetic test' };
}

function respond(...sequence) {
  return async ({ messages }) => {
    const response = sequence.shift();
    const output = typeof response === 'function' ? response(JSON.parse(messages.at(-1).content)) : response;
    return { input_tokens: 24, output_tokens: 11, finish_reason: 'stop', text: JSON.stringify(output) };
  };
}

test('measure each real DuckDB read once, including multi-query legacy tools', async () => {
  await withLegacy(legacy => withFixture(engine, seedSql, async file => {
    for (const [group, calls, queries] of [
      ['B2', [aggregate, { ...aggregate, window: 'assessment' }], 2],
      ['B3', [{ tool: 'compare', by: [] }, { tool: 'explain', by: ['region'] }], 6],
    ]) {
      const report = await measure(engine.api, file, read => workflow({ ...setup(), read, group, legacy,
        generate: respond({ calls }, ({ results, queries_left }) => {
          assert.equal(results.length, 2);
          assert.ok(results.every(row => !row.error));
          assert.equal(queries_left, 40 - queries);
          return { answer: { status: 'test' } };
        }) }));
      assert.equal(report.reason, 'answer');
      assert.deepEqual(report.answer, { status: 'test' });
      assert.ok(report.rows_scanned > 0);
      assert.equal(report.scans.length, queries);
      assert.equal(new Set(report.scans.map(scan => scan.query_id)).size, queries);
      assert.equal(report.scans.reduce((n, s) => n + s.physical_read_bytes, 0), report.measures.scanned_bytes);
      assert.equal(report.measures.input_tokens, 48);
      assert.equal(report.measures.output_tokens, 22);
      assert.equal(report.measures.tool_calls, 2);
      assert.doesNotMatch(JSON.stringify(report.messages), /scenario|workspace_id|verified-v1-|SELECT |cohort|Excluded|orders-1/);
    }
  }));
});

test('file reads and scanned rows count different work across repeated aggregates', async () => {
  const events = [];
  const setup = 'CREATE TABLE items AS SELECT hash(i) AS value FROM range(1000000) t(i)';
  await withFixture(engine, setup, file => withMeasuredRead({ ...engine, limits }, file,
    row => events.push(row), async read => {
      const sql = 'SELECT SUM(value) FROM items';
      assert.deepEqual(await read(sql, []), await read(sql, []));
    }));
  assert.deepEqual(events.map(e => e.rows_scanned), [1_000_000, 1_000_000]);
  assert.ok(events[0].physical_read_bytes > 0);
  assert.equal(events[1].physical_read_bytes, 0);
});

test('a failed statement cannot inherit native counters from the prior query', async () => {
  const events = [];
  await withFixture(engine, seedSql, file => withMeasuredRead({ ...engine, limits }, file,
    row => events.push(row), async read => {
      await read('SELECT count(DISTINCT id) FROM validation_sales', []);
      await assert.rejects(read('SELECT * FROM nonexistent', []));
      assert.ok(events[0].complete && events[0].rows_scanned > 0);
      assert.equal(events[1].complete, false);
      assert.notEqual(events[1].query_id, events[0].query_id);
    }));
});

test('both arms enforce the same coverage, authorization and ratio restrictions before reads', async () => {
  for (const group of ['B2', 'B3']) {
    for (const [id, reason] of [['coverage-unknown', 'COVERAGE_UNKNOWN'], ['coverage-outside', 'OUTSIDE_COVERAGE'],
      ['snapshot-early', 'SNAPSHOT_BEFORE_ASSESSMENT_END'], ['ratio-forbidden', 'RATIO_CONTRIBUTIONS_NOT_AUTHORIZED'],
      ['dimension-denied', 'ACCESS_DENIED']]) {
      const run = await workflow({ ...setup(id), group, read: assert.fail, generate: respond(
        data => { assert.equal(data.reads_blocked, reason); return { calls: [aggregate] }; },
        data => { assert.deepEqual(data.results, [{ error: reason }]); return { answer: {} }; },
      ) });
      assert.equal(run.measures.queries, 0);
      assert.equal(run.measures.tool_calls, 1);
    }
  }
});

test('invalid calls, SQL, excess cost and out-of-budget responses never reach the reader or grader', async () => {
  const context = { ...setup('diagnosis-capped'), group: 'B3', read: assert.fail };
  const outcome = await workflow({ ...context, generate: respond(
    { calls: [null, { tool: { toString: null } }, { tool: 'constructor' }, { tool: 'sql', sql: 'SELECT 1' },
      { ...aggregate, sql: 'SELECT 1' }, { tool: 'explain', by: ['region'] }] },
    data => {
      assert.deepEqual(data.results.map(row => row.error), [...Array(5).fill('INVALID_REQUEST'), 'QUERY_BUDGET_LIMIT']);
      return { answer: { status: 'test' } };
    },
  ) });
  assert.equal(outcome.measures.queries, 0);
  const rejected = await workflow({ ...context, profile: { ...profile, max_tokens: 30 },
    generate: respond({ answer: { status: 'test' } }) });
  assert.equal(rejected.answer, null);
  assert.equal(rejected.reason, 'length');
  const noRoom = await workflow({ ...context, generate: async () =>
    ({ text: '', input_tokens: 0, output_tokens: 0, finish_reason: 'length' }) });
  assert.equal(noRoom.reason, 'length');
  assert.equal(noRoom.measures.input_tokens, 0);
  assert.equal(noRoom.measures.output_tokens, 0);
  await assert.rejects(workflow({ ...context, generate: async () =>
    ({ text: '{"answer":{}}', input_tokens: 1, output_tokens: 0, finish_reason: 'stop' }) }));
  const invalid = await workflow({ ...context, generate: respond(...Array(4).fill({ calls: Array(9).fill(aggregate) })) });
  assert.equal(invalid.reason, 'no_answer');
  assert.equal(invalid.turns.length, 4);
  assert.equal(invalid.measures.queries, 0);
});

test('malformed or missing coverage and observation times always block both model readers', async () => {
  const context = setup();
  const valid = context.grant.snapshot;
  for (const snapshot of [
    undefined, {}, { ...valid, complete: 'true' }, { ...valid, observed_at: undefined },
    { ...valid, observed_at: '2050-02-30T00:00:00Z' }, { ...valid, coverage: {} }, { ...valid, coverage: [] },
    { ...valid, coverage: { start: valid.coverage.start } },
    { ...valid, coverage: { ...valid.coverage, start: '2020-00-00' } },
    { ...valid, coverage: { ...valid.coverage, end_exclusive: 99999999 } },
    { ...valid, coverage: { ...valid.coverage, end_exclusive: valid.coverage.start } },
  ]) {
    for (const group of ['B2', 'B3']) {
      const run = await workflow({ ...context, group, grant: { ...context.grant, snapshot }, read: assert.fail,
        generate: respond({ calls: [aggregate] }, data => {
          assert.deepEqual(data.results, [{ error: 'COVERAGE_UNKNOWN' }]);
          return { answer: {} };
        }) });
      assert.equal(run.measures.queries, 0);
    }
  }
});

test('coverage must include each authorized window in either chronological order', async () => {
  const context = setup();
  const { grant, task } = context;
  const later = { start: '2069-01-01', end_exclusive: '2069-02-01' };
  for (const [change, scope, error] of [
    [{ baseline_period: later }, grant, 'OUTSIDE_COVERAGE'],
    [{ period: { ...task.goal.period, start: '2010-01-01' } }, grant, 'OUTSIDE_COVERAGE'],
    [{ baseline_period: null }, grant, 'COVERAGE_UNKNOWN'],
    [{ period: { ...task.goal.period, end_exclusive: null } }, grant, 'COVERAGE_UNKNOWN'],
    [{}, { ...grant, metrics: 'orders' }, 'ACCESS_DENIED'],
    [{}, { ...grant, dimensions: null }, 'ACCESS_DENIED'],
  ]) {
    for (const group of ['B2', 'B3']) {
      const changed = { ...task, goal: { ...task.goal, ...change } };
      const run = await workflow({ ...context, group, grant: scope, task: changed, read: assert.fail,
        generate: respond({ calls: [aggregate] }, data => {
          assert.deepEqual(data.results, [{ error }]);
          return { answer: {} };
        }) });
      assert.equal(run.measures.queries, 0);
    }
  }
});

test('the per-turn token limit applies even when the total budget has room', async () => {
  const context = { ...setup(), profile: { ...profile, max_tokens: 24_576 }, read: assert.fail };
  for (const output_tokens of [3072, 3073]) {
    const trial = await workflow({ ...context, generate: async () => ({
      text: '{"answer":{"status":"test"}}', input_tokens: 120, output_tokens, finish_reason: 'stop',
    }) });
    assert.equal(trial.reason, output_tokens === 3072 ? 'answer' : 'length');
    assert.equal(trial.measures.output_tokens, output_tokens);
  }
});
