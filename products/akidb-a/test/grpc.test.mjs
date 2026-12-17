// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { status } from '@grpc/grpc-js';
import { definition, policy, seed } from './support/catalog.mjs';
import { loadEngine, withFixture } from './support/duckdb.mjs';
import { withGrpcServer } from './support/grpc.mjs';
import { withServer } from './support/mcp.mjs';

const stable = ({ query_id, elapsed_ms, ...result }) => result;

test('gRPC serves the same authorized snapshot results as MCP', { timeout: 15000 }, () =>
  withFixture(loadEngine(), seed, async database => {
    const policyPath = join(dirname(database), 'policy.json');
    await writeFile(policyPath, JSON.stringify({ ...policy, model: definition, metrics: ['sales'] }));
    await withGrpcServer(database, policyPath, async call => {
      await assert.rejects(call('listMetrics', {}, false), { code: status.UNAUTHENTICATED });
      for (const metric of ['clients', 'unknown']) {
        await assert.rejects(call('queryMetrics', { metrics: [metric] }), {
          code: status.NOT_FOUND, details: 'UNKNOWN_METRIC',
        });
      }
      await withServer(database, policyPath, async ({ request, call: mcp }) => {
        await request('initialize', { protocolVersion: '2025-11-25', capabilities: {},
          clientInfo: { name: 'test', version: '1' } });
        const scope = { group_by: ['region'], metrics: ['sales'], grouping: 'rollup' };
        await assert.rejects(call('queryMetrics', { ...scope, grouping: 2, budget: { max_rows: 0 } }),
          { code: status.INVALID_ARGUMENT });
        const result = await call('queryMetrics', { ...scope, grouping: 2 });
        assert.equal(result.rows.at(-1).sales, '48.01');
        assert.deepEqual(stable(result), stable((await mcp('query_metrics', scope)).structuredContent));
        assert.deepEqual(stable(await call('profileDimension', { dimension: 'price' })),
          stable((await mcp('profile_dimension', { dimension: 'price' })).structuredContent));
        assert.deepEqual(await call('listMetrics', {}), (await mcp('list_metrics')).structuredContent);
      });
    });
  }));
