// Licensed under the Apache License, Version 2.0.

import { registerDataset } from 'akidb-a';
import { definition } from './catalog.mjs';

const ref = (metric, version = 1) => ({ metric, version });
const when = (column, value) => ({ filter: { column, op: 'eq', value } });
const prior = (base, unit, offset, count = 1) =>
  ({ version: 1, aggregation: 'prior_period', unit, base, offset: { unit: offset, count } });
const cumulative = (base, unit, window) => ({ version: 1, aggregation: 'cumulative', unit, base, window });

export const metricDefinition = {
  ...structuredClone(definition),
  dimensions: {
    ...structuredClone(definition.dimensions),
    week: { version: 1, column: 'placed_at', bucket: 'week' },
    quarter: { version: 1, column: 'placed_at', bucket: 'quarter' },
    year: { version: 1, column: 'placed_at', bucket: 'year' },
  },
  metrics: {
    ...structuredClone(definition.metrics),
    paid_share: { version: 1, aggregation: 'ratio', unit: 'fraction',
      numerator: { aggregation: 'count', ...when('status', 'paid') }, denominator: { aggregation: 'count' } },
    unit_price: { version: 1, aggregation: 'derived', unit: 'USD/order',
      expression: { op: 'divide', left: ref('sales', 3), right: ref('orders') } },
    month_sales: cumulative(ref('sales', 3), 'USD', { to_date: 'month' }),
    recent_clients: cumulative(ref('clients'), 'accounts', { trailing: 3 }),
    recent_price: cumulative(ref('per_unit'), 'USD/unit', { trailing: 2 }),
    previous_sales: prior(ref('sales', 3), 'USD', 'bucket'),
    last_year_orders: prior(ref('orders'), 'orders', 'year'),
    last_year_month_sales: prior(ref('month_sales'), 'USD', 'year'),
    growth: { version: 1, aggregation: 'derived', unit: 'fraction',
      expression: { op: 'divide', left: { op: 'subtract', left: ref('sales', 3), right: ref('previous_sales') },
        right: ref('previous_sales') } },
  },
  rollups: {
    daily: { version: 1, dimensions: ['region', 'status', 'day'],
      metrics: ['orders', 'sales', 'paid', 'average', 'lowest', 'highest', 'per_unit', 'units', 'paid_share'] },
    clients: { version: 1, dimensions: ['region', 'month'], metrics: ['clients', 'orders'] },
  },
};
export const metricModel = registerDataset(metricDefinition);
