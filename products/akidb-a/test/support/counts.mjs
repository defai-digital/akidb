// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { compileCountRollup } from '../../index.mjs';

export function countFixture(size) {
  assert.ok(Number.isSafeInteger(size) && size >= 1000 && size % 10 === 0);
  return `CREATE TABLE runs AS SELECT
    9007199254740992 + i AS id,
    CASE WHEN i % 10 = 9 THEN 'other' ELSE 'cedar' END AS workspace_id,
    CASE WHEN i % 101 = 0 THEN NULL WHEN i % 5 < 3 THEN 'hot'
         ELSE 'model-' || (i % 1021) END AS model_id,
    CASE WHEN i % 97 = 0 THEN NULL WHEN i % 3 = 0 THEN 'failed'
         ELSE 'succeeded' END AS outcome
    FROM range(${size}) AS r(i)`;
}

// Independent of DuckDB, SQL grouping and GROUPING_ID. Row zero is below
// the ID bound and each tenth row belongs to another workspace.
export function expectedCounts(size) {
  const models = new Map();
  for (let i = 1; i < size; i++) {
    if (i % 10 === 9) continue;
    const model = i % 101 === 0 ? null : i % 5 < 3 ? 'hot' : 'model-' + (i % 1021);
    const outcome = i % 97 === 0 ? null : i % 3 === 0 ? 'failed' : 'succeeded';
    if (!models.has(model)) models.set(model, new Map());
    const outcomes = models.get(model);
    outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
  }
  let total = 0;
  const rows = [];
  for (const [model, outcomes] of models) {
    let subtotal = 0;
    for (const [outcome, count] of outcomes) {
      rows.push(JSON.stringify([model, outcome, '0', String(count)]));
      subtotal += count;
    }
    rows.push(JSON.stringify([model, null, '1', String(subtotal)]));
    total += subtotal;
  }
  rows.push(JSON.stringify([null, null, '3', String(total)]));
  return rows.sort();
}

export const bindings = ['cedar', 9007199254740993n];
const sourceSql = 'SELECT model_id, outcome FROM runs WHERE workspace_id = ? AND id >= ?';
export const combined = compileCountRollup({
  sourceSql,
  dimensions: ['model_id', 'outcome'],
  groupingSets: [['model_id', 'outcome'], ['model_id'], []],
});

export const separate = [
  `SELECT model_id, outcome, 0::BIGINT AS grouping_id, count(*) AS row_count
   FROM (${sourceSql}) GROUP BY model_id, outcome`,
  `SELECT model_id, NULL::VARCHAR AS outcome, 1::BIGINT AS grouping_id, count(*) AS row_count
   FROM (${sourceSql}) GROUP BY model_id`,
  `SELECT NULL::VARCHAR AS model_id, NULL::VARCHAR AS outcome, 3::BIGINT AS grouping_id,
          count(*) AS row_count FROM (${sourceSql})`,
];

export async function runSeparate(read) {
  const rows = [];
  for (const sql of separate) rows.push(...await read(sql, bindings));
  return rows;
}

export function canonicalCounts(rows, size) {
  const population = BigInt(size / 10 * 9 - 1);
  assert.deepEqual(rows.filter(row => row.grouping_id === 3n), [
    { model_id: null, outcome: null, grouping_id: 3n, row_count: population },
  ]);
  for (const level of [0n, 1n]) {
    assert.equal(rows.reduce((n, row) => n + (row.grouping_id === level ? row.row_count : 0n), 0n), population);
  }
  return rows.map(({ model_id, outcome, grouping_id, row_count }) =>
    JSON.stringify([model_id, outcome, grouping_id.toString(), row_count.toString()])).sort();
}
