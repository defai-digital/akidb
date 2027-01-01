// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { activeReader, loadEngine, readCases, registerReader, withDirect } from './support/duckdb.mjs';

test('standalone workloads use direct DuckDB until a consumer registers a comparison reader', () => {
  const baseline = loadEngine();
  assert.deepEqual(baseline.routes, { direct: withDirect });
  assert.equal(activeReader().open, withDirect);
  assert.deepEqual(readCases(baseline), [['DuckDB', baseline, withDirect, 1]]);

  const adapter = {
    api: { version: () => 'fixture-engine' }, nodeApiVersion: 'fixture-api',
    label: 'fixture', open: async () => {}, concurrency: 2, preload: import.meta.url,
    versions: { driver: 'fixture-driver' },
  };
  assert.throws(() => registerReader({ ...adapter, concurrency: 0 }), TypeError);
  registerReader(adapter);
  const engine = loadEngine();
  assert.equal(engine.api, adapter.api);
  assert.deepEqual(engine.versions, { driver: 'fixture-driver', duckdb: 'fixture-engine', node_api: 'fixture-api' });
  assert.deepEqual(engine.routes, { direct: withDirect, owner: adapter.open });
  assert.equal(activeReader().open, adapter.open);
  assert.deepEqual(readCases(engine)[1], ['fixture', engine, adapter.open, 2]);
  assert.throws(() => registerReader(adapter), /already registered/);
});
