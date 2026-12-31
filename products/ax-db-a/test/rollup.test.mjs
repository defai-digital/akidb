import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileCountRollup } from '../index.mjs';

const plan = {
  sourceSql: 'SELECT "re""gion", "type" FROM sales WHERE workspace = ?',
  dimensions: ['re"gion', 'type'],
  groupingSets: [['re"gion', 'type'], ['re"gion'], []],
};

test('quotes identifiers and passes the authorized source and bindings through once', () => {
  const sql = compileCountRollup(plan);
  assert.equal(sql.match(/workspace = \?/g).length, 1);
  assert.ok(sql.includes('grouping_id("re""gion", "type")'));
  assert.ok(sql.endsWith('GROUP BY GROUPING SETS (("re""gion", "type"), ("re""gion"), ())'));
});

test('rejects malformed or duplicate groupings and conflicting output names', () => {
  assert.throws(() => compileCountRollup({ ...plan, sourceSql: 'SELECT 1;' }), TypeError);
  for (const dimensions of [null, [], Array.from({ length: 64 }, (_, i) => 'd' + i)]) {
    assert.throws(() => compileCountRollup({ ...plan, dimensions }), RangeError);
  }
  for (const name of ['', null, 'x\0y']) {
    assert.throws(() => compileCountRollup({ ...plan, dimensions: [name], groupingSets: [[name]] }), TypeError);
  }
  for (const groupingSets of [null, []]) {
    assert.throws(() => compileCountRollup({ ...plan, groupingSets }), TypeError);
  }
  assert.throws(() => compileCountRollup({ ...plan, groupingSets: [['unknown']] }), TypeError);
  assert.throws(() => compileCountRollup({ ...plan, groupingSets: [plan.dimensions, , []] }), TypeError);
  assert.throws(() => compileCountRollup({ ...plan, groupingSets: [plan.dimensions, Array(1)] }), TypeError);
  assert.throws(() => compileCountRollup({ ...plan, groupingSets: [plan.dimensions, [...plan.dimensions].reverse()] }), TypeError);
  assert.throws(() => compileCountRollup({ ...plan, groupingSets: [['re"gion']] }), TypeError);
  assert.throws(() => compileCountRollup({ ...plan, dimensions: ['ROW_COUNT'] }), TypeError);
  assert.throws(() => compileCountRollup({ ...plan, dimensions: ['Type', 'type'] }), TypeError);
});
