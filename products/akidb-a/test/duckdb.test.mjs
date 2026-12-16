// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileCountRollup } from 'akidb-a';
import { bindings, canonicalCounts, combined, countFixture, expectedCounts, runSeparate } from './support/counts.mjs';
import { loadEngine, withDirect, withFixture } from './support/duckdb.mjs';

const engine = loadEngine();
test('the 63-dimension grouping mask stays exact for real NULL keys and grand totals', async () => {
  const dimensions = Array.from({ length: 63 }, (_, i) => 'd' + i);
  const sourceSql = 'SELECT ' + dimensions.map(name => 'NULL::INTEGER AS ' + name).join(', ');
  const sql = compileCountRollup({ sourceSql, dimensions, groupingSets: [dimensions, []] });
  await withFixture(engine, 'SELECT 1', file => withDirect(engine, file, async read => {
    const rows = await read(sql + ' ORDER BY grouping_id', []);
    assert.deepEqual(rows.map(row => row.grouping_id), [0n, 2n ** 63n - 1n]);
    for (const row of rows) {
      assert.equal(row.row_count, 1n);
      assert.ok(dimensions.every(name => row[name] === null));
    }
  }));
});

test('DuckDB returns matching totals over skew, NULL keys and exact BIGINT bindings', async () => {
  const size = 100_000;
  await withFixture(engine, countFixture(size), file => withDirect(engine, file, async read => {
    const expected = expectedCounts(size);
    assert.deepEqual(canonicalCounts(await runSeparate(read), size), expected);
    assert.deepEqual(canonicalCounts(await read(combined, bindings), size), expected);
    assert.deepEqual(await read(combined, ['empty', bindings[1]]), [
      { model_id: null, outcome: null, grouping_id: 3n, row_count: 0n },
    ]);
  }));
});
