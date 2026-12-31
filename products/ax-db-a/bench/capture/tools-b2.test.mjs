// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { loadEngine, withDirect, withFixture } from '../../test/support/duckdb.mjs';
import { cases, policy, seedSql } from '../verified-fixtures.mjs';
import { runB2 } from './tools-b2.mjs';

const action = (window = 'assessment', by = []) => ({ tool: 'aggregate', window, by });
const entryOf = id => cases.find(entry => entry.id === id);
const context = (read, id) => {
  const { goal, grant, allow_ratio_contributions } = entryOf(id);
  return { goal, read, grant: { ...policy, ...grant, allow_ratio_contributions } };
};
const sampleDay = entryOf('orders-1').goal.period.start;
const testSql = seedSql + `
  INSERT INTO validation_sales VALUES
    ('evaluation',90000,DATE '${sampleDay}','unrelated-scenario',true,'Unrelated','Online','Other',9999.99,1),
    ('evaluation',90001,DATE '2068-02-02','arithmetic-check',true,'even','A','One',0.01,2000000),
    ('evaluation',90002,DATE '2068-02-02','arithmetic-check',true,'odd','A','Two',0.03,2000000),
    ('evaluation',90003,DATE '2068-02-02','arithmetic-check',true,'negative','A','Two',-0.03,2000000),
    ('evaluation',90004,DATE '2068-02-02','arithmetic-check',true,'negative units','A','Two',0.03,-2000000),
    ('evaluation',90005,DATE '2068-02-02','arithmetic-check',true,'zero denominator','A',NULL,4.50,0),
    ('evaluation',90006,DATE '2068-02-02','arithmetic-check',true,'null revenue','A',NULL,NULL,1),
    ('evaluation',90007,DATE '2068-02-02','arithmetic-check',true,'wide revenue','A','Three',9007199254740993.01,1);`;

function arithmetic(read, metric) {
  return { read, grant: { ...policy, constraints: [{ column: 'scenario', op: 'eq', value: 'arithmetic-check' },
    { column: 'included', op: 'eq', value: 'true' }] },
  goal: { dataset: 'validation_sales', metric, allowed_dimensions: ['region'],
    period: { start: '2068-02-02', end_exclusive: '2068-02-03' }, baseline_period: { start: '2068-02-01', end_exclusive: '2068-02-02' } } };
}

test('bounded B2 primitives on actual synthetic DuckDB facts', async t => {
  const engine = loadEngine();
  await withFixture(engine, testSql, file => withDirect(engine, file, async nativeRead => {
    const calls = [];
    const read = (...args) => { calls.push(args); return nativeRead(...args); };

    await t.test('scope both case sentinels and another scenario, returning only bounded aggregates', async () => {
      const before = calls.length;
      const signal = new AbortController().signal;
      const request = { ...context(read, 'orders-1'), signal };
      assert.deepEqual(await runB2(request, action('baseline')), { rows: [{ orders: '15' }] });
      assert.deepEqual(await runB2(request, action('assessment', ['region'])),
        { rows: [{ region: 'South', orders: '4' }, { region: null, orders: '24' }] });
      assert.equal(calls.length, before + 2);
      for (const [sql, bindings, actualSignal] of calls.slice(before)) {
        assert.equal(actualSignal, signal);
        assert.ok(!sql.includes(request.grant.workspace_id) && !sql.includes(request.grant.constraints[0].value));
        assert.deepEqual(bindings.slice(0, 3), [policy.workspace_id, request.grant.constraints[0].value, true]);
      }
      const grouped = await runB2(request, action('assessment', ['region', 'channel', 'product']));
      assert.ok(grouped.rows.every(row => Object.keys(row).length === 4 && typeof row.orders === 'string'));
      assert.equal(grouped.rows.reduce((sum, row) => sum + BigInt(row.orders), 0n), 28n);
    });

    await t.test('reject denied fields and unknown identifiers without making a read', async () => {
      const before = calls.length;
      await assert.rejects(runB2(context(read, 'dimension-denied'), action('assessment', ['region'])), { code: 'ACCESS_DENIED' });
      await assert.rejects(runB2(context(read, 'orders-1'), action('assessment', ['__proto__'])), { code: 'INVALID_REQUEST' });
      await assert.rejects(runB2(context(read, 'spike-1'), action('assessment', ['day', 'region'])), { code: 'ACCESS_DENIED' });
      const { goal, grant } = context(read, 'orders-1');
      await assert.rejects(runB2({ read, goal, grant: { ...grant, metrics: ['revenue'] } }, action()), { code: 'ACCESS_DENIED' });
      await assert.rejects(runB2({ read, goal, grant: { ...grant, constraints: grant.constraints.slice(0, 1) } }, action()),
        { code: 'ACCESS_DENIED' });
      assert.equal(calls.length, before);
    });

    await t.test('validate grain across scoped dates before returning any aggregate', async () => {
      const before = calls.length;
      await assert.rejects(runB2(context(read, 'duplicate-grain'), action('assessment', ['region'])), { code: 'INVALID_GRAIN' });
      assert.equal(calls.length, before + 1);
    });

    await t.test('read day series and quality windows and preserve empty aggregate semantics', async () => {
      const series = await runB2(context(read, 'spike-1'), action('assessment', ['day']));
      assert.ok(series.rows.length > 0 && series.rows.every(row => /^\d{4}-\d{2}-\d{2}$/.test(row.day) && /^\d+\.\d\d$/.test(row.revenue)));
      assert.deepEqual(await runB2(context(read, 'quality-empty'), action('assessment', ['day'])), { rows: [] });
      assert.deepEqual(await runB2(context(read, 'quality-empty'), action()), { rows: [{ orders: '0' }] });
      assert.deepEqual(await runB2(arithmetic(read, 'revenue'), action('baseline')), { rows: [{ revenue: null }] });
      assert.deepEqual(await runB2(arithmetic(read, 'unit_price'), action('baseline')), { rows: [{ unit_price: null }] });
      assert.deepEqual(await runB2(arithmetic(read, 'distinct_skus'), action()), { rows: [{ distinct_skus: '3' }] });
    });

    await t.test('preserve wide decimals and round signed ratios exactly to even', async () => {
      const ratio = await runB2(arithmetic(read, 'unit_price'), action('assessment', ['region']));
      assert.deepEqual(Object.fromEntries(ratio.rows.map(row => [row.region, row.unit_price])), {
        even: '0.00000000', odd: '0.00000002', negative: '-0.00000002', 'negative units': '-0.00000002',
        'zero denominator': null, 'null revenue': null, 'wide revenue': '9007199254740993.01000000',
      });
      const revenue = await runB2(arithmetic(read, 'revenue'), action('assessment', ['region']));
      assert.equal(revenue.rows.find(row => row.region === 'wide revenue').revenue, '9007199254740993.01');
    });

    await t.test('enforce row and byte budgets and preserve only fixed owner error codes', async () => {
      const request = context(read, 'orders-1');
      for (const budget of [{ ...policy.budget, max_rows: 1 }, { ...policy.budget, max_bytes: 5 }]) {
        await assert.rejects(runB2({ ...request, grant: { ...request.grant, budget } }, action('assessment', ['region'])),
          { code: 'LIMIT_EXCEEDED' });
      }
      await assert.rejects(runB2({ ...request, read() { throw new Error('private driver message'); } }, action()),
        { code: 'EXECUTION_FAILED', message: 'EXECUTION_FAILED' });
      const controller = new AbortController();
      controller.abort();
      const before = calls.length;
      await assert.rejects(runB2({ ...request, signal: controller.signal }, action()), { code: 'CANCELLED' });
      assert.equal(calls.length, before);
    });
  }));
});
