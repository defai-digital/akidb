// Licensed under the Apache License, Version 2.0.

import { readFileSync } from 'node:fs';

// dbt-core 1.12.8 wrote both documents from the project in ./dbt. MetricFlow
// 0.214.0 wrote expected.json. Plain SQL over the same tables agrees with it.
const read = file => readFileSync(new URL('./dbt/' + file, import.meta.url), 'utf8');
export const manifest = JSON.parse(read('semantic_manifest.json'));
export const osi = JSON.parse(read('osi_document.json'));
export const expected = JSON.parse(read('expected.json'));
export const tables = ['orders', 'customers'].map(name => `CREATE TABLE ${name} AS ${read(`models/${name}.sql`)};`).join('\n');

const required = type => ({ type, nullable: false });
const optional = type => ({ type, nullable: true });
const units = { order_count: 'orders', buyers: 'customers', units: 'units', rows_by_one: 'orders', paid_share: 'fraction',
  open_share: 'fraction', revenue_per_order: 'USD/order', percent: 'percent' };
export const context = {
  datasets: {
    orders: { dataset: 'orders', version: 1, grain: ['workspace_id', 'order_id'], time_field: 'ordered_at', columns: {
      workspace_id: required('VARCHAR'), order_id: required('BIGINT'), customer_id: optional('VARCHAR'),
      ordered_at: optional('TIMESTAMP'), amount: optional('DECIMAL(24,2)'), quantity: optional('BIGINT'),
      status: optional('VARCHAR') } },
    customers: { dataset: 'customers', version: 1, grain: ['workspace_id', 'id'], columns: {
      workspace_id: required('VARCHAR'), id: required('VARCHAR'), region: optional('VARCHAR') } },
  },
  metrics: Object.fromEntries(manifest.metrics.map(({ name }) => [name, { unit: units[name] ?? 'USD' }])),
};
