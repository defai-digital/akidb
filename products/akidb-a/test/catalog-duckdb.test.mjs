// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyze, profileDataset, registerDataset } from 'akidb-a';
import { planChart } from '../examples/chart-query.mjs';
import { chart, common, definition, model, permit, policy, seed, tables } from './support/catalog.mjs';
import { loadEngine, withDirect, withFixture, withOwner } from './support/duckdb.mjs';

const routes = process.env.AX_BI_ROOT ? ['direct', 'owner'] : ['direct'];
const metrics = ['sales', 'orders', 'per_unit'];
const empty = { orders: '0', clients: '0', sales: null, paid: null, average: null,
  lowest: null, highest: null, per_unit: null, units: null, mean_units: null };
const run = (read, changes = {}, overrides) => analyze(model, { ...chart, ...changes }, permit(read, overrides));
const profile = (read, field, changes = {}) =>
  profileDataset(model, { ...common, field, ...changes }, permit(read));

// Independent single-level queries over the authorized facts. Each dimension
// is expanded separately, so a misplaced bit or confused NULL fails parity.
async function reference(read, mask) {
  const region = mask & 2 ? 'NULL::VARCHAR' : 'a.region COLLATE "binary"';
  const status = mask & 1 ? 'NULL::VARCHAR' : 'o.status COLLATE "binary"';
  const group = [mask & 2 ? null : '1', mask & 1 ? null : '2'].filter(Boolean).join(',');
  const sql = `SELECT ${region} AS region, ${status} AS status, '${mask}' AS grouping_id,
      count(*)::VARCHAR AS orders, sum(o.amount)::VARCHAR AS sales,
      count(DISTINCT o.account_id COLLATE "binary")::VARCHAR AS clients,
      sum(CASE WHEN o.status COLLATE "binary"='paid' THEN o.amount END)::VARCHAR AS paid
    FROM main.orders o LEFT JOIN main.accounts a
      ON a.workspace_id COLLATE "binary" = o.workspace_id COLLATE "binary"
      AND a.id COLLATE "binary" = o.account_id COLLATE "binary"
    WHERE o.workspace_id COLLATE "binary" = ? AND o.visible
      AND o.placed_at >= ?::TIMESTAMP AND o.placed_at < ?::TIMESTAMP
    ${group && 'GROUP BY ' + group} ORDER BY 1 NULLS LAST, 2 NULLS LAST`;
  return read(sql, ['cedar', common.period.start, common.period.end_exclusive]);
}

for (const route of routes) {
  const engine = loadEngine(route === 'owner');
  const open = route === 'owner' ? withOwner : withDirect;
  const fixture = (sql, fn) => withFixture(engine, sql, file => open(engine, file, fn));

  test(route + ' • chart plans preserve ascending order, authorized filters, totals and strict limits', () =>
    fixture(seed, async read => {
      const query = {
        columns: ['region'], metrics: ['sales', 'orders'], orderby: [['region', true]],
        filters: [{ col: 'status', op: '==', val: 'paid' }],
      };
      const execute = changes => analyze(model, planChart(model, { ...query, ...changes }, common.budget), permit(read));
      const result = await execute({ row_limit: 3 });
      assert.deepEqual(result.rows, [
        { region: 'East', sales: '0.20', orders: '1' },
        { region: 'West', sales: '0.10', orders: '1' },
        { region: null, sales: '44.01', orders: '4' },
      ]);
      assert.equal(result.plan.grouping, 'detail');
      assert.deepEqual(result.plan.filters, [{ dimension: 'status', op: 'eq' }]);
      assert.deepEqual((await execute({ columns: [], orderby: [] })).rows, [{ sales: '44.31', orders: '6' }]);
      await assert.rejects(execute({ row_limit: 2 }), { code: 'LIMIT_EXCEEDED' });
      assert.deepEqual((await execute({ filters: [{ col: 'region', op: 'IS NULL' }] })).rows,
        [{ region: null, sales: '44.01', orders: '5' }]);
    }));

  test(route + ' • exact aggregates and source versions across scoped joins, filters and UTC boundaries', () =>
    fixture(seed, async read => {
      const result = await run(read);
      assert.deepEqual(result.rows, [{
        orders: '5', clients: '4', sales: '3.00', paid: '-0.70', average: '0.75000000',
        lowest: '-1.00', highest: '3.70', per_unit: null, units: '0', mean_units: '0.00000000',
      }]);
      assert.equal(result.schema.find(c => c.name === 'sales').type, 'DECIMAL(38,2)');
      assert.equal(result.schema.find(c => c.name === 'average').rounding, 'half_even');
      assert.equal(result.source.metrics.sales, 3);
      assert.equal(result.source.snapshot_id, 'nov-7');
      assert.deepEqual(result.source.relationships, {});
      const rows = await run(read, { metrics, group_by: ['region'], grouping: 'rollup' });
      assert.deepEqual(rows.source.relationships, { account: 2 });
      assert.deepEqual(rows.source.dimensions, { region: 2 });
      assert.deepEqual(rows.rows, [
        { region: 'East', grouping_id: '0', sales: '0.20', orders: '1', per_unit: '0.10000000' },
        { region: 'West', grouping_id: '0', sales: '3.80', orders: '2', per_unit: '3.80000000' },
        { region: null, grouping_id: '0', sales: '-1.00', orders: '2', per_unit: '0.33333333' },
        { region: null, grouping_id: '1', sales: '3.00', orders: '5', per_unit: null },
      ]);
      const filters = [
        { dimension: 'region', op: 'eq', value: 'West' }, { dimension: 'quantity', op: 'gte', value: '1' },
        { dimension: 'price', op: 'lt', value: '0.20' }, { dimension: 'flag', op: 'eq', value: 'true' },
        { dimension: 'time', op: 'gte', value: '2026-11-01T00:00:00Z' },
      ];
      const filtered = await run(read, { filters, metrics, group_by: ['month', 'day', 'time'] });
      assert.deepEqual(filtered.rows, [{ month: '2026-11-01', day: '2026-11-01',
        time: '2026-11-01T00:00:00.000000Z', sales: '0.10', orders: '1', per_unit: '0.10000000' }]);
      assert.equal(JSON.stringify(filtered).includes('West'), false);
      const query = { ...chart, filters: [{ dimension: 'status', op: 'eq', value: "' OR true --" }] };
      assert.deepEqual((await run(read, query)).rows, [empty]);
      assert.deepEqual((await run(read, { ...query, group_by: ['month'] })).rows, []);
      assert.deepEqual((await run(read, { ...query, group_by: ['month'], grouping: 'cube' })).rows,
        [{ ...empty, month: null, grouping_id: '1' }]);
      await assert.rejects(run(read, { group_by: ['region'], budget: { ...chart.budget, max_rows: 2 } }),
        { code: 'LIMIT_EXCEEDED' });
    }));

  test(route + ' • detail, rollup and cube match independent binary SQL groups at every level', () =>
    fixture(seed, async read => {
      for (const [grouping, levels] of [['rollup', [0, 1, 3]], ['cube', [0, 1, 2, 3]]]) {
        const rows = [];
        for (const level of levels) rows.push(...await reference(read, level));
        const result = await run(read, { group_by: ['region', 'status'],
          metrics: ['orders', 'sales', 'clients', 'paid'], grouping });
        assert.deepEqual(result.rows, rows);
        assert.equal(result.groups_evaluated, rows.length);
      }
    }));

  test(route + ' • exact distributions, missing values, discrete quantiles and insufficient data', () =>
    fixture(seed, async read => {
      const result = await profile(read, 'price');
      assert.deepEqual(result.profile, { field: 'price', sampled: false, row_count: '5', missing: '1',
        distinct: '4', range: { min: '-1.00', max: '3.70' },
        quantiles: { method: 'nearest_rank', p25: '-1.00', p50: '0.10', p75: '0.20' } });
      const region = await profile(read, 'region');
      assert.deepEqual(region.rows, [{ value: 'West', frequency: '2' }, { value: null, frequency: '2' },
        { value: 'East', frequency: '1' }]);
      assert.equal(region.profile.quantiles, null);
      assert.equal((await profile(read, 'time')).profile.range.max, '2026-11-30T23:59:59.999999Z');
      assert.equal((await profile(read, 'day')).profile.quantiles.p50, '2026-11-15');
      assert.deepEqual((await profile(read, 'flag')).rows, [{ value: 'true', frequency: '5' }]);
      const missing = await profile(read, 'price', { filters: [{ dimension: 'price', op: 'is_null' }] });
      assert.deepEqual(missing.rows, [{ value: null, frequency: '1' }]);
      assert.deepEqual(missing.warnings, ['ALL_MISSING']);
      assert.equal(missing.profile.range, null);
      const none = await profile(read, 'price',
        { filters: [{ dimension: 'price', op: 'gt', value: '123.00' }] });
      assert.deepEqual(none.rows, []);
      assert.equal(none.profile.quantiles, null);
      assert.deepEqual(none.warnings, ['EMPTY_POPULATION']);
      await assert.rejects(profile(read, 'price', { budget: { ...chart.budget, max_rows: 4 } }),
        { code: 'LIMIT_EXCEEDED' });
    }));

  test(route + ' • rejects an undeclared DuckDB rowid column and validates a declared BIGINT grain key', async () => {
    const rowidModel = registerDataset({
      dataset: 'orders', version: 1, grain: ['workspace_id', 'rowid'],
      columns: {
        workspace_id: { type: 'VARCHAR', nullable: false },
        rowid: { type: 'BIGINT', nullable: false },
        label: { type: 'VARCHAR', nullable: false },
      },
      dimensions: { rowid: { column: 'rowid', version: 1 }, label: { column: 'label', version: 1 } },
      metrics: { n: { version: 1, aggregation: 'count', unit: 'rows' } },
    });
    const request = { dataset: 'orders', version: 1, mode: 'exact', budget: common.budget,
      metrics: ['n'], group_by: ['rowid'] };
    const host = read => permit(read, { dataset: rowidModel, metrics: ['n'],
      dimensions: ['rowid'], constraints: [] });
    const declared = `CREATE TABLE orders(workspace_id VARCHAR COLLATE NOCASE,
      rowid BIGINT, label VARCHAR COLLATE NOCASE);`;

    await fixture(`CREATE TABLE orders(workspace_id VARCHAR COLLATE NOCASE, label VARCHAR COLLATE NOCASE);
      INSERT INTO orders VALUES ('cedar','a'), ('cedar','b');`, read =>
      assert.rejects(analyze(rowidModel, request, host(read)), { code: 'EXECUTION_FAILED' }));

    await fixture(declared + `INSERT INTO orders VALUES ('cedar',10,'a'), ('cedar',20,'b');`, async read => {
      const result = await analyze(rowidModel, request, host(read));
      assert.deepEqual(result.rows, [{ rowid: '10', n: '1' }, { rowid: '20', n: '1' }]);
    });

    await fixture(declared + `INSERT INTO orders VALUES ('cedar',10,'a'), ('cedar',10,'b');`, read =>
      assert.rejects(analyze(rowidModel, request, host(read)), { code: 'INVALID_GRAIN' }));
  });

  test(route + ' • large integer sums, half-even fractions, exact top K including ties and NULLs', () =>
    fixture(tables + `INSERT INTO orders VALUES
      ('cedar',1,'a','2026-11-01',1.00,9007199254740993,'paid',true),
      ('cedar',2,'b','2026-11-01',2.00,9007199254740993,'paid',true),
      ('cedar',3,'c','2026-11-01',1.00,200000000,'paid',true),
      ('cedar',4,'d','2026-11-01',3.00,-200000000,'paid',true),
      ('cedar',5,'e','2026-11-01',-1.00,-200000000,'paid',true),
      ('cedar',6,'f','2026-11-01',NULL,NULL,'paid',true);`, async read => {
      const filtered = { filters: [{ dimension: 'account', op: 'lte', value: 'b' }] };
      const result = await run(read, { ...filtered, metrics: ['units', 'mean_units'] });
      assert.deepEqual(result.rows, [{ units: '18014398509481986', mean_units: '9007199254740993.00000000' }]);
      const by = { group_by: ['account'], metrics: ['per_unit'] };
      assert.deepEqual((await run(read, by)).rows.map(row => row.per_unit),
        ['0.00000000', '0.00000000', '0.00000000', '-0.00000002', '0.00000000', null]);
      const top = { ...by, top_k: { metric: 'per_unit', limit: 5 }, budget: { ...chart.budget, max_rows: 5 } };
      const best = await run(read, top);
      assert.equal(best.groups_evaluated, 6);
      assert.deepEqual(best.rows.map(row => row.account), ['c', 'e', 'b', 'a', 'd']);
      await assert.rejects(run(read, top, { budget: { ...policy.budget, max_rows: 5 } }),
        { code: 'LIMIT_EXCEEDED' });
      const first = await run(read, { ...top, metrics: ['units'], top_k: { metric: 'units', limit: 1 } });
      assert.deepEqual(first.rows, [{ account: 'a', units: '9007199254740993' }]);
    }));

  for (const scale of [4, 38]) {
    test(route + ' • exact DECIMAL(' + scale + ',' + scale + ') groups, profiles and arithmetic', async () => {
      const type = `DECIMAL(${scale},${scale})`;
      const max = '0.' + '9'.repeat(scale);
      const half = '0.5'.padEnd(scale + 2, '0');
      const zero = '0.' + '0'.repeat(scale);
      const sql = `CREATE TABLE rates(workspace_id VARCHAR, id BIGINT, label VARCHAR, rate ${type});
        INSERT INTO rates VALUES
          ('cedar',1,'a','-${max}'), ('cedar',2,'-.5000',-0.5), ('cedar',3,'c',0),
          ('cedar',4,'.5000',0.5), ('cedar',5,'e','${max}'), ('cedar',6,NULL,NULL)`;
      const metric = aggregation => ({ version: 1, unit: 'rate', aggregation, column: 'rate' });
      const ratio = (numerator, denominator) =>
        ({ version: 1, unit: 'ratio', aggregation: 'ratio_of_sums', numerator, denominator });
      const rates = registerDataset({
        dataset: 'rates', version: 1, grain: ['workspace_id', 'id'],
        columns: { workspace_id: definition.columns.workspace_id, id: definition.columns.order_id,
          label: { type: 'VARCHAR', nullable: true }, rate: { type, nullable: true } },
        dimensions: { rate: { column: 'rate', version: 1 }, label: { column: 'label', version: 1 } },
        metrics: { n: metric('count_distinct'), low: metric('min'), high: metric('max'),
          total: metric('sum'), mean: metric('avg'), forward: ratio('rate', 'id'), inverse: ratio('id', 'rate') },
      });
      const base = { dataset: rates.dataset, version: 1, mode: 'exact', budget: common.budget };
      const metrics = Object.keys(rates.metrics);
      await fixture(sql, async read => {
        const host = permit(read, { dataset: rates, metrics, dimensions: ['rate', 'label'],
          profiles: ['rate'], constraints: [] });
        const query = options => analyze(rates, { ...base, metrics, group_by: [], ...options }, host);
        const values = ['-' + max, '-' + half, zero, half, max, null];
        const groups = await query({ group_by: ['rate'], metrics: ['n'] });
        assert.deepEqual(groups.rows, values.map(rate => ({ rate, n: rate === null ? '0' : '1' })));
        const profile = await profileDataset(rates, { ...base, field: 'rate' }, host);
        assert.deepEqual(profile.rows, values.map(value => ({ value, frequency: '1' })));
        assert.deepEqual(profile.profile.range, { min: '-' + max, max });
        assert.deepEqual(profile.profile.quantiles, {
          method: 'nearest_rank', p25: '-' + half, p50: zero, p75: half,
        });
        assert.deepEqual((await query({})).rows, [{
          n: '5', low: '-' + max, high: max, total: zero, mean: '0.00000000', forward: '0.00000000', inverse: null,
        }]);
        const filters = value => [{ dimension: 'rate', op: 'eq', value }];
        assert.deepEqual((await query({ group_by: ['label'], filters: filters('-0.5') })).rows, [{
          label: '-.5000', n: '1', low: '-' + half, high: '-' + half, total: '-' + half,
          mean: '-0.50000000', forward: '-0.25000000', inverse: '-4.00000000',
        }]);
        for (const invalid of ['.5', '-.5000', '1', '0.' + '1'.repeat(scale + 1), 0.5]) {
          await assert.rejects(query({ filters: filters(invalid) }), { code: 'INVALID_REQUEST' });
        }
      });
    });
  }
}

test('validates physical types, visible grain and join cardinality even if filters would hide the defect', async () => {
  const engine = loadEngine();
  const input = { ...chart, group_by: ['region'], filters: [{ dimension: 'region', op: 'eq', value: 'East' }] };
  for (const [sql, code] of [
    ["INSERT INTO accounts VALUES ('cedar','A','West')", 'INVALID_RELATIONSHIP'],
    ["INSERT INTO accounts VALUES ('cedar',NULL,'Nowhere')", 'INVALID_SOURCE'],
    ["INSERT INTO orders VALUES ('cedar',3,'A','2026-12-01',1,1,'paid',true)", 'INVALID_GRAIN'],
    ["UPDATE orders SET placed_at='infinity' WHERE order_id=4", 'INVALID_SOURCE'],
    ["UPDATE orders SET order_id=NULL WHERE order_id=4", 'INVALID_SOURCE'],
    ['DELETE FROM orders; ALTER TABLE orders ALTER amount TYPE DECIMAL(24,3)', 'INVALID_SOURCE'],
  ]) {
    await withFixture(engine, seed + sql, file => withDirect(engine, file, async read => {
      await assert.rejects(run(read, input), { code });
    }));
  }
  const def = structuredClone(definition);
  def.relationships.account.cardinality = 'one_to_one';
  const one = registerDataset(def);
  await withFixture(engine, seed, file => withDirect(engine, file, read =>
    assert.rejects(analyze(one, input, permit(read, { dataset: one })), { code: 'INVALID_RELATIONSHIP' })));
});
