// Licensed under the Apache License, Version 2.0.

import { registerDataset } from '../index.mjs';

const required = type => ({ type, nullable: false });
export const model = registerDataset({
  dataset: 'orders', version: 1, grain: ['workspace_id', 'order_id'], time_field: 'placed_at',
  columns: { workspace_id: required('VARCHAR'), order_id: required('BIGINT'), region: required('VARCHAR'),
    account: required('BIGINT'), placed_at: required('TIMESTAMP'), amount: required('DECIMAL(18,2)') },
  dimensions: { region: { version: 1, column: 'region' }, day: { version: 1, column: 'placed_at', bucket: 'day' },
    month: { version: 1, column: 'placed_at', bucket: 'month' } },
  metrics: {
    orders: { version: 1, aggregation: 'count', unit: 'orders' },
    sales: { version: 1, aggregation: 'sum', column: 'amount', unit: 'USD' },
    accounts: { version: 1, aggregation: 'count_distinct', column: 'account', unit: 'accounts' },
    month_sales: { version: 1, aggregation: 'cumulative', unit: 'USD', base: { metric: 'sales', version: 1 },
      window: { to_date: 'month' } },
  },
  rollups: { daily: { version: 1, dimensions: ['region', 'day'], metrics: ['orders', 'sales'] } },
});
// Regions are skewed: the first holds about a third of the rows.
export const seed = rows => `CREATE TABLE orders AS SELECT 'cedar' AS workspace_id, i::BIGINT AS order_id,
  'r' || floor(20 * power((i * 7919 % 1000003) / 1000003, 3))::INTEGER AS region, (i * 31 % 50021)::BIGINT AS account,
  TIMESTAMP '2025-01-01' + to_seconds(i * 104729 % 31536000) AS placed_at,
  ((i * 37 % 100000) / 100)::DECIMAL(18,2) AS amount FROM range(${rows}) t(i);`;
export const period = { start: '2025-01-01', end_exclusive: '2026-01-01', timezone: 'UTC' };
const inYear = "WHERE workspace_id = 'cedar' AND placed_at >= '2025-01-01' AND placed_at < '2026-01-01'";
export const plans = {
  by_region: { metrics: ['orders', 'sales'], group_by: ['region'],
    sql: `SELECT region, count(*)::VARCHAR AS orders, sum(amount)::VARCHAR AS sales FROM orders ${inYear}
      GROUP BY 1 ORDER BY region COLLATE "binary"` },
  by_region_month: { metrics: ['orders', 'sales'], group_by: ['region', 'month'],
    sql: `SELECT region, date_trunc('month', placed_at)::DATE::VARCHAR AS month, count(*)::VARCHAR AS orders,
      sum(amount)::VARCHAR AS sales FROM orders ${inYear} GROUP BY 1, 2 ORDER BY region COLLATE "binary", month` },
  month_to_date: { metrics: ['month_sales'], group_by: ['day'],
    sql: `SELECT day::DATE::VARCHAR AS day, (sum(sales) OVER (PARTITION BY date_trunc('month', day) ORDER BY day))::VARCHAR
      AS month_sales FROM (SELECT date_trunc('day', placed_at) AS day, sum(amount) AS sales FROM orders ${inYear}
      GROUP BY 1) ORDER BY day` },
  // No stored cell can answer a distinct count, so this one reads the facts.
  distinct_accounts: { metrics: ['accounts'], group_by: ['region'],
    sql: `SELECT region, count(DISTINCT account)::VARCHAR AS accounts FROM orders ${inYear}
      GROUP BY 1 ORDER BY region COLLATE "binary"` },
};


export const fixtureId = 'sales-skew-exact-v1';
export const scales = Object.freeze([100_000, 1_000_000, 5_000_000, 10_000_000]);
const sparseStart = '2025-11-02';
const sparseEnd = '2025-11-05';
const sparseRegion = 'r19';
const dateRegion = `WHERE workspace_id = 'cedar' AND region = '${sparseRegion}' AND
  placed_at >= TIMESTAMP '${sparseStart}' AND placed_at < TIMESTAMP '${sparseEnd}'`;
const dailyYear = "WHERE day >= DATE '2025-01-01' AND day < DATE '2026-01-01'";

// B1 maintains the same grain and measures as the release's declared
// daily rollup, with independently written SQL and its own table.
export const dailyRollup = `CREATE OR REPLACE TABLE reference_daily AS
  SELECT region COLLATE "binary" AS region, date_trunc('day', placed_at)::DATE AS day,
         count(*)::BIGINT AS orders, sum(amount) AS sales
  FROM orders WHERE workspace_id COLLATE "binary" = 'cedar' GROUP BY 1, 2`;

export const baselinePlans = {
  by_region: { ...plans.by_region, columns: ['region', 'orders', 'sales'],
    rollupSQL: `SELECT region, sum(orders)::VARCHAR AS orders, sum(sales)::VARCHAR AS sales
      FROM reference_daily ${dailyYear} GROUP BY 1 ORDER BY region COLLATE "binary"` },
  by_region_month: { ...plans.by_region_month, columns: ['region', 'month', 'orders', 'sales'],
    rollupSQL: `SELECT region, date_trunc('month', day)::DATE::VARCHAR AS month,
      sum(orders)::VARCHAR AS orders, sum(sales)::VARCHAR AS sales
      FROM reference_daily ${dailyYear} GROUP BY 1, 2 ORDER BY region COLLATE "binary", month` },
  month_to_date: { ...plans.month_to_date, columns: ['day', 'month_sales'],
    rollupSQL: `SELECT day::VARCHAR AS day,
      (sum(sales) OVER (PARTITION BY date_trunc('month', day) ORDER BY day))::VARCHAR AS month_sales
      FROM (SELECT day, sum(sales) AS sales FROM reference_daily ${dailyYear} GROUP BY 1)
      ORDER BY day` },
  distinct_accounts: { ...plans.distinct_accounts, columns: ['region', 'accounts'] },
  sparse_region_day: { metrics: ['orders', 'sales'], group_by: ['region', 'day'],
    columns: ['region', 'day', 'orders', 'sales'],
    period: { start: sparseStart, end_exclusive: sparseEnd, timezone: 'UTC' },
    filters: [{ dimension: 'region', op: 'eq', value: sparseRegion }],
    sql: `SELECT region, date_trunc('day', placed_at)::DATE::VARCHAR AS day,
      count(*)::VARCHAR AS orders, sum(amount)::VARCHAR AS sales FROM orders
      ${dateRegion} GROUP BY 1, 2 ORDER BY region COLLATE "binary", day`,
    rollupSQL: `SELECT region, day::VARCHAR AS day, orders::VARCHAR AS orders, sales::VARCHAR AS sales
      FROM reference_daily WHERE region COLLATE "binary" = '${sparseRegion}'
        AND day >= DATE '${sparseStart}' AND day < DATE '${sparseEnd}'
      ORDER BY region COLLATE "binary", day` },
};

const dateList = Array.from({ length: 365 }, (_, day) =>
  new Date(Date.UTC(2025, 0, day + 1)).toISOString().slice(0, 10));
const monthList = dateList.filter(date => date.endsWith('-01'));
const monthByDay = dateList.map(date => Number(date.slice(5, 7)) - 1);
const regions = Array.from({ length: 20 }, (_, i) => 'r' + i).sort();
const totals = () => ({ orders: 0, cents: 0 });
const asMoney = cents => String(Math.floor(cents / 100)) + '.' + String(cents % 100).padStart(2, '0');
const measures = ({ orders, cents }) => ({ orders: String(orders), sales: asMoney(cents) });

/** Follow the fixture's arithmetic without issuing SQL. Work in exact integer cents. */
export function expectedRows(rows) {
  // A 10-million-row fixture can contribute at most 10^12 cents, within
  // the exact integer range of Number. No DECIMAL is converted to Number.
  const cells = Array.from({ length: 20 }, () => Array.from({ length: 365 }, totals));
  const accounts = Array.from({ length: 20 }, () => new Set());
  for (let i = 0; i < rows; i++) {
    const region = Math.floor(20 * ((i * 7919 % 1000003) / 1000003) ** 3);
    const day = Math.floor((i * 104729 % 31536000) / 86400);
    cells[region][day].orders++;
    cells[region][day].cents += i * 37 % 100000;
    accounts[region].add(i * 31 % 50021);
  }
  const expected = { by_region: [], by_region_month: [], month_to_date: [],
    distinct_accounts: [], sparse_region_day: [], daily: [] };
  const days = Array.from({ length: 365 }, totals);
  for (const region of regions) {
    const index = Number(region.slice(1));
    const yearly = totals();
    const months = Array.from({ length: 12 }, totals);
    for (const [dayIndex, cell] of cells[index].entries()) {
      if (!cell.orders) continue;
      const day = dateList[dayIndex];
      const values = measures(cell);
      expected.daily.push({ region, day, ...values });
      if (region === sparseRegion && sparseStart <= day && day < sparseEnd) {
        expected.sparse_region_day.push({ region, day, ...values });
      }
      for (const total of [yearly, months[monthByDay[dayIndex]], days[dayIndex]]) {
        total.orders += cell.orders;
        total.cents += cell.cents;
      }
    }
    if (!yearly.orders) continue;
    expected.by_region.push({ region, ...measures(yearly) });
    expected.distinct_accounts.push({ region, accounts: String(accounts[index].size) });
    for (const [index, month] of months.entries()) {
      if (month.orders) expected.by_region_month.push({ region, month: monthList[index], ...measures(month) });
    }
  }
  let running = 0;
  for (const [index, day] of dateList.entries()) {
    if (day.endsWith('-01')) running = 0;
    if (!days[index].orders) continue;
    running += days[index].cents;
    expected.month_to_date.push({ day, month_sales: asMoney(running) });
  }
  return expected;
}
