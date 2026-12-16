// Licensed under the Apache License, Version 2.0.

// Run with Node.js 24 and the DuckDB peer installed. Keep chart input
// separate from the trusted snapshot, workspace and paid-order policy.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerDataset } from 'akidb-a';
import { planChart } from './chart-query.mjs';

async function demo() {
  const root = await mkdtemp(join(tmpdir(), 'akidb-a-chart-'));
  try {
    const data = join(root, 'orders');
    const producer = fileURLToPath(new URL('./orders.mjs', import.meta.url));
    const cli = fileURLToPath(new URL('./bin/akidb-a.mjs', import.meta.resolve('akidb-a')));
    const options = { encoding: 'utf8', stdio: 'pipe', windowsHide: true };
    execFileSync(process.execPath, [producer, data], options);
    const policyFile = join(data, 'policy.json');
    const policy = JSON.parse(await readFile(policyFile, 'utf8'));
    const model = registerDataset(policy.model);
    const { max_rows, timeout_ms } = policy.budget;
    const args = [cli, 'analyze', '--database', join(data, 'sales.duckdb'), '--policy', policyFile];

    function chart(query) {
      const plan = planChart(model, query, { max_rows, timeout_ms });
      if (!plan) return null;
      const output = execFileSync(process.execPath, args, { ...options, input: JSON.stringify(plan) });
      const result = JSON.parse(output);
      assert.equal(result.exact, true);
      assert.equal(result.source.snapshot_id, policy.snapshot.id);
      return result.rows;
    }

    const metrics = ['sales', 'paid_orders'];
    const rows = chart({ columns: ['country'], metrics, orderby: [['country', true]] });
    // The policy excludes the void order and the other workspace's sale.
    assert.deepEqual(rows, [
      { country: 'JP', sales: '60.00', paid_orders: '1' },
      { country: 'TW', sales: '30.00', paid_orders: '1' },
      { country: null, sales: '0.10', paid_orders: '1' },
    ]);
    const totals = chart({ columns: [], metrics });
    assert.deepEqual(totals, [{ sales: '90.10', paid_orders: '3' }]);
    assert.equal(chart({ columns: [], metrics, sql: 'SELECT * FROM orders' }), null);
    const [total] = totals;
    return { summary: `USD ${total.sales} from ${total.paid_orders} paid orders`, rows, total, raw_query: 'rejected' };
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

function installationHint() {
  // Probe only on failure. Do not print the child's paths or raw loader errors.
  try {
    createRequire(import.meta.url)('@duckdb/node-api');
  } catch (error) {
    const platform = `${process.platform}-${process.arch}`;
    if (error.code === 'MODULE_NOT_FOUND') {
      return `DuckDB dependencies are missing on ${platform}. ` +
        'Run npm ci --ignore-scripts --include=optional with registry access or a populated cache, then npm test.';
    }
    return `DuckDB could not load on ${platform}. Check the native binary and Node.js architecture.`;
  }
  return 'Check the example files, Node.js 24+ and @duckdb/node-api@2.0.0-r.1.';
}

try {
  console.log(JSON.stringify(await demo(), null, 2));
} catch {
  console.error('Chart demo failed. ' + installationHint());
  process.exitCode = 1;
}
