// Licensed under the Apache License, Version 2.0.

// Create a private, synthetic snapshot and JSON inputs for the CLI tutorial.
// Run in the package checkout after npm ci. Never touch an existing directory.
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import { registerDataset } from 'akidb-a';

if (process.argv.length !== 3) throw new Error('Usage: node examples/orders.mjs new-directory');
const directory = resolve(process.argv[2]);
await mkdir(directory, { mode: 0o700 });
const database = await DuckDBInstance.create(join(directory, 'sales.duckdb'), { threads: '1' });
try {
  const connection = await database.connect();
  try {
    const result = await connection.run(`
      CREATE TABLE orders(workspace_id VARCHAR, id BIGINT, country VARCHAR,
        ordered_on DATE, amount DECIMAL(18,2), status VARCHAR);
      INSERT INTO orders VALUES
        ('cedar',1,'JP','2026-11-01',60.00,'paid'),
        ('cedar',2,'JP','2026-11-02',20.00,'void'),
        ('cedar',3,'TW','2026-11-02',30.00,'paid'),
        ('cedar',4,NULL,'2026-11-15',0.10,'paid'),
        ('other',5,'TW','2026-11-20',999.99,'paid')
    `);
    result.closeSync();
  } finally {
    connection.closeSync();
  }
} finally {
  database.closeSync();
}

const model = {
  dataset: 'orders', version: 1,
  columns: {
    workspace_id: { type: 'VARCHAR', nullable: false },
    id: { type: 'BIGINT', nullable: false },
    country: { type: 'VARCHAR', nullable: true },
    ordered_on: { type: 'DATE', nullable: false },
    amount: { type: 'DECIMAL(18,2)', nullable: false, unit: 'USD' },
    status: { type: 'VARCHAR', nullable: false },
  },
  grain: ['workspace_id', 'id'], time_field: 'ordered_on',
  dimensions: { country: { column: 'country', version: 1 } },
  metrics: {
    sales: { aggregation: 'sum', column: 'amount', version: 1, unit: 'USD' },
    paid_orders: { aggregation: 'count', version: 1, unit: 'orders' },
  },
};
registerDataset(model);
const period = { start: '2026-11-01', end_exclusive: '2026-12-01', timezone: 'UTC' };
const budget = { timeout_ms: 5000, max_rows: 100 };
const request = { dataset: model.dataset, version: model.version, mode: 'exact', period, budget };
const policy = {
  model, workspace_id: 'cedar', metrics: ['sales', 'paid_orders'], dimensions: ['country'],
  profiles: ['country'], constraints: [{ column: 'status', op: 'eq', value: 'paid' }],
  snapshot: { id: 'example-orders-1', observed_at: new Date().toISOString(), complete: true },
  budget: { ...budget, max_bytes: 65_536 },
};
const save = (filename, data) => writeFile(join(directory, filename), JSON.stringify(data, null, 2) + '\n',
  { flag: 'wx', mode: 0o600 });
await save('policy.json', policy);
await save('analyze.json', { ...request, group_by: ['country'], grouping: 'rollup', metrics: policy.metrics });
await save('profile.json', { ...request, field: 'country' });
console.log('Created sales.duckdb, policy.json, analyze.json and profile.json. Expected total USD 90.10.');
