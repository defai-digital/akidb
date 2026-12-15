// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bindings, canonicalCounts, combined, countFixture, expectedCounts, runSeparate } from './support/counts.mjs';
import { loadEngine, withDirect, withFixture } from './support/duckdb.mjs';

const engine = loadEngine();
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
