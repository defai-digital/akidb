// Exercise the built SDK against the CI server using a supported consumer
// runtime, independently of the Node.js version required by the test runner.
import assert from 'node:assert/strict';
import { AkiDBClient } from '../dist/index.js';

const target = process.env.AKIDB_SERVER_ADDR;
assert.ok(target, 'AKIDB_SERVER_ADDR must address the isolated test server');
const dimensions = Number(process.env.AKIDB_TEST_DIM ?? '8');
assert.ok(Number.isInteger(dimensions) && dimensions > 0);
const vector = new Array(dimensions).fill(0);
vector[0] = 1;

const client = new AkiDBClient({ target, timeoutMs: 10_000, maxRetries: 5 });
const id = 'live-ts-runtime';
try {
  assert.ok((await client.health()).healthy);
  assert.ok((await client.insert(id, vector, { text: 'Runtime compatibility' })).success);
  assert.ok((await client.get(id)).found);
  assert.ok((await client.search(vector, 5)).some((hit) => hit.id === id));
  assert.ok((await client.delete(id)).success);
  assert.equal((await client.get(id)).found, false);
  console.log(`Built SDK round trip passed on Node.js ${process.version}`);
} finally {
  client.close();
}
