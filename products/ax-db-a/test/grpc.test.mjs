// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { Metadata, status } from '@grpc/grpc-js';
import { grpcConfiguration, serveGrpc } from '../src/grpc.mjs';
import { definition, model, policy, seed } from './support/catalog.mjs';
import { loadEngine, withDirect, withFixture } from './support/duckdb.mjs';
import { grpcClient, withGrpcServer } from './support/grpc.mjs';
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


test('an RPC deadline cancels an active read and releases analytics admission', { timeout: 12000 }, () =>
  withFixture(loadEngine(), seed, database => withDirect(loadEngine(), database, async nativeRead => {
    const token = randomBytes(32).toString('hex');
    const endpoint = grpcConfiguration('127.0.0.1:0', token);
    const ready = Promise.withResolvers();
    const controller = new AbortController();
    const owner = new EventEmitter();
    let stall = true;
    const read = (sql, bindings, signal) => {
      if (!stall) return nativeRead(sql, bindings, signal);
      stall = false;
      owner.emit('read');
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          owner.emit('interrupt');
          reject(signal.reason);
        }, { once: true });
      });
    };
    const server = serveGrpc({ policy: { ...policy, dataset: model }, read, ...endpoint },
      controller.signal, ready.resolve);
    let client;
    try {
      const port = await Promise.race([ready.promise, server.then(() => assert.fail('Server closed early'))]);
      client = grpcClient(port);
      await new Promise((resolve, reject) => client.waitForReady(Date.now() + 5000,
        error => error ? reject(error) : resolve()));
      const metadata = new Metadata();
      metadata.set('authorization', 'Bearer ' + token);
      const query = timeout => new Promise((resolve, reject) => client.queryMetrics(
        { metrics: ['sales'] }, metadata, { deadline: Date.now() + timeout },
        (error, response) => error ? reject(error) : resolve(response)));
      const wait = { signal: AbortSignal.timeout(5000) };
      const started = once(owner, 'read', wait);
      const interrupted = once(owner, 'interrupt', wait);
      const deadline = assert.rejects(query(1000), { code: status.DEADLINE_EXCEEDED });
      await Promise.all([started, interrupted, deadline]);
      const result = await query(5000);
      assert.equal(result.result.fields.rows.listValue.values[0].structValue.fields.sales.stringValue, '48.01');
    } finally {
      client?.close();
      controller.abort();
      await server;
    }
  })));

test('gRPC stops when the startup callback requests shutdown', { timeout: 5000 }, async () => {
  const token = randomBytes(32).toString('hex');
  const controller = new AbortController();
  let bound;
  await serveGrpc({ policy: { ...policy, dataset: model }, ...grpcConfiguration('127.0.0.1:0', token) },
    controller.signal, port => {
      bound = port;
      controller.abort();
    });
  assert.ok(bound > 0);
});
