// Licensed under the Apache License, Version 2.0.

import { registerDataset } from 'akidb-a';

const required = type => ({ type, nullable: false });
const optional = type => ({ type, nullable: true });
export const definition = {
  dataset: 'orders', version: 7, grain: ['workspace_id', 'order_id'], time_field: 'placed_at',
  columns: {
    workspace_id: required('VARCHAR'), order_id: required('BIGINT'), account_id: optional('VARCHAR'),
    placed_at: optional('TIMESTAMP'), amount: { ...optional('DECIMAL(24,2)'), unit: 'USD' },
    quantity: optional('BIGINT'), status: required('VARCHAR'), visible: required('BOOLEAN'),
  },
  relationships: {
    account: {
      table: 'accounts', version: 2, cardinality: 'many_to_one', key: 'account_id', target_key: 'id',
      columns: { workspace_id: required('VARCHAR'), id: required('VARCHAR'), region: optional('VARCHAR') },
    },
  },
  dimensions: {
    region: { version: 2, relationship: 'account', column: 'region' },
    account: { version: 1, column: 'account_id' },
    month: { version: 1, column: 'placed_at', bucket: 'month' },
    day: { version: 1, column: 'placed_at', bucket: 'day' },
    time: { version: 1, column: 'placed_at' },
    price: { version: 1, column: 'amount' },
    quantity: { version: 1, column: 'quantity' },
    status: { version: 1, column: 'status' },
    flag: { version: 1, column: 'visible' },
  },
  metrics: {
    orders: { version: 1, aggregation: 'count', unit: 'orders' },
    clients: { version: 1, aggregation: 'count_distinct', column: 'account_id', unit: 'accounts' },
    sales: { version: 3, aggregation: 'sum', column: 'amount', unit: 'USD' },
    paid: { version: 1, aggregation: 'sum', column: 'amount', unit: 'USD',
      filter: { column: 'status', op: 'eq', value: 'paid' } },
    average: { version: 1, aggregation: 'avg', column: 'amount', unit: 'USD' },
    lowest: { version: 1, aggregation: 'min', column: 'amount', unit: 'USD' },
    highest: { version: 1, aggregation: 'max', column: 'amount', unit: 'USD' },
    per_unit: { version: 1, aggregation: 'ratio_of_sums', numerator: 'amount',
      denominator: 'quantity', unit: 'USD/unit' },
    units: { version: 1, aggregation: 'sum', column: 'quantity', unit: 'units' },
    mean_units: { version: 1, aggregation: 'avg', column: 'quantity', unit: 'units' },
  },
};
export const model = registerDataset(definition);
export const common = {
  dataset: 'orders', version: 7, mode: 'exact',
  period: { start: '2026-11-01', end_exclusive: '2026-12-01', timezone: 'UTC' },
  budget: { timeout_ms: 5000, max_rows: 50 },
};
export const chart = { ...common, metrics: Object.keys(model.metrics), group_by: [] };
export const policy = {
  workspace_id: 'cedar', snapshot: { id: 'nov-7', observed_at: '2026-12-01T00:00:01Z', complete: true },
  metrics: Object.keys(model.metrics), dimensions: Object.keys(model.dimensions),
  profiles: Object.keys(model.dimensions), constraints: [{ column: 'visible', op: 'eq', value: 'true' }],
  budget: { timeout_ms: 5000, max_rows: 1000, max_bytes: 1_000_000 },
};
export const permit = (read, overrides = {}) => ({ authorize: () => ({ ...policy, dataset: model, read, ...overrides }) });

export const tables = `CREATE TABLE orders(
  workspace_id VARCHAR COLLATE NOCASE, order_id BIGINT, account_id VARCHAR COLLATE NOCASE,
  placed_at TIMESTAMP, amount DECIMAL(24,2), quantity BIGINT, status VARCHAR COLLATE NOCASE, visible BOOLEAN
);
CREATE TABLE accounts(workspace_id VARCHAR COLLATE NOCASE, id VARCHAR COLLATE NOCASE, region VARCHAR COLLATE NOCASE);`;

export const seed = tables + `
INSERT INTO accounts VALUES
  ('cedar','A','West'),('cedar','a',NULL),('cedar','B','East'),
  ('CEDAR','B','Private'),('foreign','A','Other'),('foreign','A','Other');
INSERT INTO orders VALUES
  ('cedar',9007199254740993,'A','2026-11-01',0.10,1,'paid',true),
  ('cedar',9007199254740994,'B','2026-11-02',0.20,2,'paid',true),
  ('cedar',3,'A','2026-11-30',3.70,0,'PAID',true),
  ('cedar',4,'a','2026-11-30 23:59:59.999999',-1.00,NULL,'paid',true),
  ('cedar',5,'missing','2026-11-15',NULL,-3,'void',true),
  ('cedar',6,NULL,'2026-10-31 23:59:59.999999',30.01,1,'paid',true),
  ('cedar',7,NULL,'2026-12-01',5.00,1,'paid',true),
  ('cedar',8,NULL,NULL,10.00,1,'paid',true),
  ('cedar',3,'B','2026-11-01',100000.00,5,'private',false),
  ('CEDAR',3,'A','2026-11-01',100000.00,5,'private',true);`;
