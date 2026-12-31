// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import * as grpc from '@grpc/grpc-js';
import * as loader from '@grpc/proto-loader';
import { executable } from './mcp.mjs';

const proto = fileURLToPath(new URL('../../src/proto/analytics.proto', import.meta.url));
const { AnalyticsService } = grpc.loadPackageDefinition(
  loader.loadSync(proto, { keepCase: true, oneofs: true })).akidb.analytics.v1;

function decode(value) {
  switch (value.kind) {
    case 'nullValue': return null;
    case 'listValue': return (value.listValue.values ?? []).map(decode);
    case 'structValue': return Object.fromEntries(
      Object.entries(value.structValue.fields ?? {}).map(([key, child]) => [key, decode(child)]));
    default: return value[value.kind];
  }
}

export function grpcClient(port) {
  return new AnalyticsService('127.0.0.1:' + port, grpc.credentials.createInsecure());
}

export async function withGrpcServer(database, policy, run, { bin = executable, cwd, env = process.env } = {}) {
  const token = randomBytes(32).toString('hex');
  const args = [bin, 'serve', '--database', database, '--policy', policy, '--listen', '127.0.0.1:0'];
  const child = spawn(process.execPath, args, { cwd, env: { ...env, AKIDB_A_GRPC_TOKEN: token } });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stderr });
  let client;
  try {
    const [line] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(10000) }),
      closed.then(end => assert.fail('gRPC process exited: ' + end)),
    ]);
    const { port } = JSON.parse(line);
    assert.ok(port > 0, line);
    lines.close();
    client = grpcClient(port);
    const call = (operation, request, authenticated = true) => new Promise((resolve, reject) => {
      const metadata = new grpc.Metadata();
      if (authenticated) metadata.set('authorization', 'Bearer ' + token);
      client[operation](request, metadata, { deadline: Date.now() + 5000 }, (error, response) =>
        error ? reject(error) : resolve(decode({ kind: 'structValue', structValue: response.result })));
    });
    await run(call);
  } finally {
    lines.close();
    client?.close();
    const stop = setTimeout(() => child.kill('SIGKILL'), 5000);
    child.kill();
    try { await closed; } finally { clearTimeout(stop); }
  }
}
