// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { analyze, registerDataset } from 'ax-db-a';
import { planChart } from '../examples/chart-query.mjs';
import { createChartShadow } from '../examples/chart-shadow.mjs';
import { loadEngine, withFixture, withOwner } from './support/duckdb.mjs';

const engine = loadEngine(true);
const require = createRequire(resolve(process.env.AX_BI_ROOT, 'ax-bi-services/package.json'));
const { parseWarehousePayload } = require('./dist/warehouse/payload.js');
const { prepareChartData, executeChartData } = require('./dist/warehouse/chartData/index.js');
const { isRawJson, stringifyWithRawJson } = require('./dist/warehouse/chartData/rawJson.js');
const { chargeChartRow } = require('./dist/warehouse/chartData/render.js');

const seed = `CREATE TABLE chart_sales(workspace_id VARCHAR, id INTEGER, region VARCHAR, category VARCHAR, qty BIGINT);
INSERT INTO chart_sales VALUES
  ('store',1,'East','Q',2), ('store',2,'East','Q',13), ('store',3,'West','Z',-1),
  ('store',4,'East','A',NULL), ('store',5,NULL,'U',0), ('store',6,'é',NULL,42),
  ('store',7,'東京','E',7), ('store',8,'Ω','Z',NULL),
  ('other',1,'Hidden','Q',99999), ('other',2,'East','Q',99999);`;
const columns = { workspace_id: 'VARCHAR', id: 'INTEGER', region: 'VARCHAR', category: 'VARCHAR', qty: 'BIGINT' };
const expressions = { orders: 'COUNT(*)', units: 'SUM(qty)', low: 'MIN(qty)', high: 'MAX(qty)',
  categories: 'COUNT(DISTINCT category)' };
const quantity = aggregation => ({ version: 1, unit: 'units', aggregation, column: 'qty' });
const model = registerDataset({
  dataset: 'chart_sales', version: 1, grain: ['workspace_id', 'id'],
  columns: Object.fromEntries(Object.entries(columns).map(([key, type]) =>
    [key, { type, nullable: !['workspace_id', 'id'].includes(key) }])),
  dimensions: Object.fromEntries(['region', 'category', 'qty'].map(column => [column, { column, version: 1 }])),
  metrics: {
    orders: { version: 1, unit: 'orders', aggregation: 'count' },
    units: quantity('sum'), low: quantity('min'), high: quantity('max'),
    categories: { version: 1, unit: 'categories', aggregation: 'count_distinct', column: 'category' },
  },
});
const budget = { max_rows: 1000, timeout_ms: 5000 };
const limits = { maxChartRows: 1000, maxChartCells: 10_000 };
const snapshot = { id: 'store-v1', observed_at: '2026-12-01T00:00:00Z', complete: true };

function host(read, policy = {}) {
  return { authorize: () => ({
    dataset: model, workspace_id: 'store', read, budget: { ...budget, max_bytes: 1_000_000 },
    snapshot,
    dimensions: Object.keys(model.dimensions), metrics: Object.keys(model.metrics), ...policy,
  }) };
}

function chartPayload(file, query) {
  // Fixed host-approved row scope. No predicate comes from the chart.
  const scope = [{ clauses: [`"workspace_id" = 'store'`] }];
  const dataset = {
    id: 1, table_name: model.dataset, schema: 'main', catalog: null, main_dttm_col: null, is_virtual: false, sql: null,
    columns: Object.entries(columns).map(([column_name, type]) =>
      ({ column_name, type, is_dttm: false, expression: null, filterable: true, groupby: true })),
    metrics: Object.entries(expressions).map(([metric_name, expression]) => ({ metric_name, expression })),
  };
  return {
    contract_version: 'warehouse-v1', op: 'chart_data', request_id: randomUUID(),
    exp: Math.floor(Date.now() / 1000) + 30, deadline_ms: 10_000,
    connection: { engine: 'duckdb', uri: 'duckdb://' + pathToFileURL(file).pathname, extra: {}, encrypted_extra: {} },
    target: { catalog: null, schema: 'main', table: null }, dataset, rls_predicates: scope,
    limits: { row_limit_default: 1000, row_limit_max: 1000, server_pagination_max: 1000, samples_row_limit: 1000 },
    query_context: { queries: [query], result_type: 'full', result_format: 'json', force: false,
      form_data: { viz_type: 'table' } },
  };
}

function prepare(file, query) {
  const input = chartPayload(file, query);
  const { payload } = parseWarehousePayload(input);
  return prepareChartData(payload, limits, input.rls_predicates);
}

const chart = (columns, metrics, filters = []) =>
  ({ columns, metrics, filters, orderby: columns.map(key => [key, true]), row_limit: budget.max_rows });
const categoryFilter = [{ col: 'category', op: '==', val: 'Q' }];

test('AX BI compiled charts and SDK agree on 80 scoped queries, denial and switch back', async t => {
  await withFixture(engine, seed, file => withOwner(engine, file, async read => {
    let originals = 0;
    let candidates = 0;
    let rows = 0;
    let empty = 0;
    const candidateRead = (...args) => { candidates++; return read(...args); };
    async function render(query, shadow) {
      const { sql, bindings } = prepare(file, query).queries[0].compiled;
      assert.match(sql, /workspace_id/);
      originals++;
      const displayed = await read(sql, bindings);
      if (shadow) {
        const plan = planChart(model, query, budget);
        assert.ok(plan);
        const result = await analyze(model, plan, host(candidateRead));
        const expected = displayed.map(row => {
          const copy = { ...row };
          for (const key of query.metrics) {
            if (row[key] === null) continue;
            assert.ok(typeof row[key] === 'bigint' || typeof row[key] === 'string');
            copy[key] = String(row[key]);
          }
          return copy;
        });
        assert.deepEqual(result.rows, expected, JSON.stringify(query));
        rows += displayed.length;
        if (!displayed.length) empty++;
      }
      return displayed;
    }
    const total = chart([], ['orders']);
    const baseline = await render(total, false);
    assert.deepEqual(baseline, [{ orders: 8n }]);
    for (const keys of [[], ['region'], ['category'], ['region', 'category']]) {
      for (const measures of [['orders'], ['low', 'high'], ['units'], ['orders', 'units', 'categories']]) {
        for (const filters of [[], categoryFilter, [{ col: 'region', op: '==', val: 'absent' }],
          [{ col: 'region', op: 'IS NULL' }], [{ col: 'category', op: 'IS NOT NULL' }]]) {
          await render(chart(keys, measures, filters), true);
        }
      }
    }
    assert.deepEqual([originals, candidates, rows, empty], [81, 80, 184, 12]);
    const plan = planChart(model, chart(['region'], ['orders'], categoryFilter), budget);
    for (const denied of [{ authorize: () => null }, host(candidateRead, { metrics: [] }),
      host(candidateRead, { dimensions: ['region'] })]) {
      await assert.rejects(analyze(model, plan, denied), { code: 'ACCESS_DENIED' });
    }
    assert.deepEqual(await render(total, false), baseline);
    assert.deepEqual([originals, candidates], [82, 80]);
    t.diagnostic(`80 matched charts, ${rows} rows, ${empty} empty results, three denials before read`);
  }));
});

test('AX BI formats the same scoped saved count through the owner and SDK', async () => {
  await withFixture(engine, seed, file => withOwner(engine, file, async read => {
    const query = chart(['region'], ['orders'], categoryFilter);
    const prepared = prepare(file, query);
    const policy = { metrics: ['orders'], dimensions: ['region', 'category'] };
    const plan = planChart(model, query, budget);
    async function format(useSdk) {
      const response = await executeChartData(prepared, async ({ sql, bindings }, accounting) => {
        const source = useSdk ? (await analyze(model, plan, host(read, policy))).rows : await read(sql, bindings);
        const names = ['region', 'orders'];
        const rows = source.map(({ region, orders }) => [region, BigInt(orders)]);
        for (const row of rows) chargeChartRow(accounting, limits.maxChartCells, names, row);
        return { names, types: ['VARCHAR', 'BIGINT'], rows };
      });
      // The display SQL belongs to the prepared AX BI query, even for the SDK callback.
      const { query: displaySql, ...result } = JSON.parse(stringifyWithRawJson(response)).results[0];
      assert.ok(displaySql);
      return result;
    }
    const expected = await format(false);
    assert.equal(expected.status, 'success');
    assert.deepEqual(expected.colnames, ['region', 'orders']);
    assert.deepEqual(expected.data, [{ region: 'East', orders: 2 }]);
    assert.deepEqual(expected.applied_filters, [{ column: 'category' }]);
    assert.deepEqual(await format(true), expected);
  }));
});

test('the compiled chart serves its baseline through sampled shadow reads, fallback and rollback', async () => {
  await withFixture(engine, seed, async file => {
    // The native owner allows a single owner per file identity. Open a second
    // owner over the same committed fixture bytes and keep both isolated.
    const candidateFile = `${file}.shadow`;
    await copyFile(file, candidateFile);
    await withOwner(engine, file, readBaseline => withOwner(engine, candidateFile, async readCandidate => {
      let originals = 0;
      let candidates = 0;
      const candidateHost = host((...args) => { candidates++; return readCandidate(...args); });
      const scope = { workspace_id: 'store', snapshot };
      const shadow = createChartShadow({ model, candidateHost, budget, sample_rate_bps: 5000 });
      const total = chart([], ['orders']);
      const grouped = chart(['region'], ['orders'], categoryFilter);
      const empty = chart(['region'], ['orders'], [{ col: 'region', op: '==', val: 'absent' }]);
      async function render(query, sample_bucket = 0) {
        let authorizedRows;
        const { sql, bindings } = prepare(file, query).queries[0].compiled;
        const baseline_schema = [...query.columns.map(name => ({ name, type: columns[name] })),
          { name: 'orders', type: 'BIGINT' }];
        const displayed = await shadow.run({ query, sample_bucket, scope, baseline_schema, async readBaseline() {
          originals++;
          authorizedRows = await readBaseline(sql, bindings);
          return authorizedRows;
        } });
        assert.equal(displayed, authorizedRows);
        await shadow.drain();
        return displayed;
      }

      assert.deepEqual(await render(total), [{ orders: 8n }]);
      shadow.setEnabled(true);
      assert.deepEqual(await render(total, 5000), [{ orders: 8n }]);
      assert.deepEqual(await render(grouped, 4999), [{ region: 'East', orders: 2n }]);
      assert.deepEqual(await render(empty), []);
      assert.deepEqual(await render({ ...grouped, orderby: [['region', false]] }), [{ region: 'East', orders: 2n }]);
      assert.equal(shadow.status().matched, 2);
      assert.equal(shadow.status().empty_matches, 1);
      assert.equal(shadow.status().skip_reasons.unsupported, 1);
      shadow.setEnabled(false);
      assert.deepEqual(await render(total), [{ orders: 8n }]);
      assert.deepEqual([originals, candidates], [6, 2]);
      assert.equal(shadow.status().skipped, 4);
      assert.equal(shadow.status().mismatched, 0);
      assert.doesNotMatch(JSON.stringify(shadow.status()), /East|store-v1|workspace_id|SELECT/);
    }));
  });
});

test('saved charts preserve the complete formatted baseline through disable', { timeout: 30_000 }, async () => {
  await withFixture(engine, seed, async file => {
    const candidateFile = `${file}.formatted-shadow`;
    await copyFile(file, candidateFile);
    await withOwner(engine, file, readLive => withOwner(engine, candidateFile, async readCandidate => {
      const query = chart(['region'], ['orders'], categoryFilter);
      const saved = prepare(file, query);
      const baseline_schema = [{ name: 'region', type: 'VARCHAR' }, { name: 'orders', type: 'BIGINT' }];
      const scope = { workspace_id: 'store', snapshot };
      const entered = Promise.withResolvers();
      let originals = 0;
      let candidates = 0;
      let mode = 'exact';
      const owner = host(async (sql, bindings, signal) => {
        candidates++;
        const rows = await readCandidate(sql, bindings, signal);
        if (mode === 'mismatch') return rows.map(row => ({ ...row, m0_0: String(BigInt(row.m0_0) + 1n) }));
        if (mode === 'hold') {
          // The real owner has returned. Keep the SDK read pending so that
          // disable can interrupt the detached workflow deterministically.
          signal.throwIfAborted();
          const stopped = once(signal, 'abort');
          entered.resolve(signal);
          await stopped;
          signal.throwIfAborted();
        }
        return rows;
      }, { metrics: ['orders'], dimensions: ['region', 'category'] });
      const candidateHost = { authorize(...args) {
        const grant = owner.authorize(...args);
        return mode === 'scope' ? { ...grant, workspace_id: 'other' } : grant;
      } };
      const shadow = createChartShadow({ model, candidateHost, budget, sample_rate_bps: 10_000 });

      async function format(prepared, goal, sampled = true) {
        const response = await executeChartData(prepared, async ({ sql, bindings }, accounting) => {
          let baseline;
          async function readBaseline(signal) {
            originals++;
            baseline = await readLive(sql, bindings, signal);
            return baseline;
          }
          const selected = sampled ? await shadow.run({ query: goal, sample_bucket: 0, scope,
            baseline_schema, readBaseline }) : await readBaseline();
          assert.equal(selected, baseline);
          const names = baseline_schema.map(column => column.name);
          const rows = selected.map(({ region, orders }) => [region, orders]);
          for (const row of rows) chargeChartRow(accounting, limits.maxChartCells, names, row);
          return { names, types: baseline_schema.map(column => column.type), rows };
        });
        return stringifyWithRawJson(response);
      }

      const expected = await format(saved, query, false);
      const { status, data, applied_filters } = JSON.parse(expected).results[0];
      assert.equal(status, 'success');
      assert.deepEqual(data, [{ region: 'East', orders: 2 }]);
      assert.deepEqual(applied_filters, [{ column: 'category' }]);
      assert.equal(await format(saved, query), expected);
      assert.equal(candidates, 0);

      shadow.setEnabled(true);
      assert.equal(await format(saved, query), expected);
      await shadow.drain();
      assert.equal(shadow.status().matched, 1);
      mode = 'scope';
      assert.equal(await format(saved, query), expected);
      await shadow.drain();
      assert.equal(candidates, 1);
      assert.equal(shadow.status().skip_reasons.scope_changed, 1);
      mode = 'mismatch';
      assert.equal(await format(saved, query), expected);
      await shadow.drain();
      assert.equal(shadow.status().mismatched, 1);

      const descending = { ...query, orderby: [['region', false]] };
      const unsupported = prepare(file, descending);
      assert.equal(await format(unsupported, descending), await format(unsupported, descending, false));
      assert.equal(shadow.status().skip_reasons.unsupported, 1);

      mode = 'hold';
      try {
        assert.equal(await format(saved, query), expected);
        const signal = await Promise.race([entered.promise, shadow.drain().then(() => undefined)]);
        assert.ok(signal, 'Expected a pending detached candidate read');
        assert.equal(signal.aborted, false);
        shadow.setEnabled(false);
        assert.equal(signal.aborted, true);
      } finally {
        shadow.setEnabled(false);
        await shadow.drain();
      }
      assert.equal(await format(saved, query), expected);
      assert.deepEqual([originals, candidates], [9, 3]);
      assert.equal(shadow.status().active, false);
      assert.equal(shadow.status().matched, 1);
      assert.equal(shadow.status().skip_reasons.cancelled, 1);
    }));
  });
});

const guardConfigured = process.env.AXBI_WAREHOUSE_WORKER_SQL_GUARD ||
  process.env.AXBI_WAREHOUSE_WORKER_SQL_GUARD_SHA256;

test('the sealed AX BI chart_data route serves one scoped KPI during shadow and rollback', {
  skip: !guardConfigured && 'Configure the native AX BI SQL guard and its digest to exercise HTTP row policy',
  timeout: 30_000,
}, async () => {
  assert.ok(process.env.AXBI_WAREHOUSE_WORKER_SQL_GUARD);
  assert.match(process.env.AXBI_WAREHOUSE_WORKER_SQL_GUARD_SHA256 ?? '', /^[a-f0-9]{64}$/i);
  const { buildWarehouseServer } = require('./dist/warehouse/server.js');
  const { runWarehouseOperation } = require('./dist/warehouse/ops.js');
  const { sealEnvelope } = require('./dist/warehouse/sealing.js');
  const token = 'a'.repeat(48);
  const key = Buffer.alloc(32, 0x2a);
  // Use the normalized query shape sent by Rails in the sealed request.
  const goal = { ...chart([], ['orders'], categoryFilter),
    row_offset: 0, is_rowcount: false, result_type: 'full', extras: {}, time_range: 'No filter' };
  const emptyGoal = { ...goal, filters: [{ col: 'category', op: '==', val: 'missing' }] };
  const scope = { workspace_id: 'store', snapshot };
  const httpSeed = `${seed}\nINSERT INTO chart_sales VALUES ('other',3,'Hidden','Q',99999);`;

  await withFixture(engine, httpSeed, async file => {
    const candidateFile = `${file}.http-shadow`;
    await copyFile(file, candidateFile);
    await withOwner(engine, candidateFile, async readCandidate => {
      let originals = 0;
      let candidates = 0;
      let authorized = true;
      const candidate = host((...args) => {
        candidates++;
        return readCandidate(...args);
      }, { metrics: ['orders'], dimensions: ['category'] });
      const shadow = createChartShadow({ model, budget, sample_rate_bps: 10_000,
        candidateHost: { authorize: () => authorized ? candidate.authorize() : null } });
      const baseline_schema = [{ name: 'orders', type: 'BIGINT' }];

      // This test seam wraps the real operation for this one fixture. The
      // worker still authenticates, opens the envelope and enforces row policy.
      const app = buildWarehouseServer({ token, key, duckdbRoot: dirname(file), maxConcurrency: 1, maxItems: 1000,
        ...limits }, { async operation(...args) {
        originals++;
        let result;
        await shadow.run({ query: args[0].chart_data.query_context.queries[0], sample_bucket: 0, scope, baseline_schema,
          signal: args[2], async readBaseline() {
            result = await runWarehouseOperation(...args);
            const chartResult = result.results[0];
            assert.equal(chartResult.status, 'success');
            assert.deepEqual(chartResult.colnames, ['orders']);
            assert.equal(isRawJson(chartResult.data), true);
            return JSON.parse(chartResult.data.text, (field, value, context) =>
              field === 'orders' ? BigInt(context.source) : value);
          } });
        return result;
      } });
      const request = (query = goal, bearer = token) => app.inject({
        method: 'POST', url: '/internal/v1/warehouse/chart_data',
        headers: { authorization: `Bearer ${bearer}` },
        payload: sealEnvelope(key, 'chart_data', JSON.stringify(chartPayload(file, query))),
      });

      try {
        const baseline = await request();
        assert.equal(baseline.statusCode, 200, baseline.body);
        const kpi = baseline.json().results[0];
        assert.deepEqual(kpi.data, [{ orders: 2 }]);
        assert.match(kpi.query, /workspace_id/);
        const emptyBaseline = await request(emptyGoal);
        assert.equal(emptyBaseline.statusCode, 200, emptyBaseline.body);
        assert.deepEqual(emptyBaseline.json().results[0].data, [{ orders: 0 }]);
        shadow.setEnabled(true);
        assert.equal((await request(goal, 'invalid')).statusCode, 401);
        assert.deepEqual([originals, candidates], [2, 0]);

        async function checkResponse(query = goal, expected = baseline) {
          const response = await request(query);
          assert.equal(response.statusCode, 200, response.body);
          assert.equal(response.body, expected.body);
          await shadow.drain();
        }
        await checkResponse();
        await checkResponse(emptyGoal, emptyBaseline);
        assert.equal(shadow.status().matched, 2);
        authorized = false;
        await checkResponse();
        assert.equal(shadow.status().skip_reasons.denied, 1);
        authorized = true;
        shadow.setEnabled(false);
        await checkResponse();
        assert.deepEqual([originals, candidates], [6, 2]);
        assert.equal(shadow.status().active, false);
        assert.equal(shadow.status().mismatched, 0);
      } finally {
        shadow.setEnabled(false);
        await shadow.drain();
        await app.close();
      }
    });
  });
});
