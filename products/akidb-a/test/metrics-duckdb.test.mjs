// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { test } from 'node:test';
import { analyze, buildRollup, createAnalyticsRuntime, profileDataset, registerDataset } from 'akidb-a';
import { common, definition, policy, seed, tables } from './support/catalog.mjs';
import { loadEngine, withDirect, withFixture, withOwner, withWriter } from './support/duckdb.mjs';
import { metricDefinition, metricModel as model } from './support/metrics.mjs';

const engine = loadEngine(Boolean(process.env.AX_BI_ROOT));
const routes = process.env.AX_BI_ROOT ? { direct: withDirect, owner: withOwner } : { direct: withDirect };
const reuse = { principal_id: 'p1', policy_version: 'r1', source_version: 's1', data_revision: '1' };
const everything = { dataset: model, metrics: Object.keys(model.metrics), dimensions: Object.keys(model.dimensions) };
const host = (read, overrides) => ({ authorize: () => ({ ...policy, ...everything, read, ...overrides }) });
const period = (start, end_exclusive) => ({ start, end_exclusive, timezone: 'UTC' });
const { period: november, ...unbounded } = common;
const run = (read, plan, overrides) => analyze(model, { ...unbounded, budget: { ...common.budget, max_rows: 1000 },
  period: november, group_by: [], ...plan }, host(read, overrides));
const build = (writer, rollup, overrides, request = {}) => buildRollup(model,
  { rollup, budget: { max_rows: 1000, timeout_ms: 5000 }, ...request },
  host(() => assert.fail('a build reads inside its transaction'),
    { reuse, transaction: writer.transaction, ...overrides }));

for (const [route, open] of Object.entries(routes)) {
  const fixture = (sql, work) => withFixture(engine, sql, file => open(engine, file, work));

  test(route + ' • filtered ratios, derived metrics, windows and prior periods over real facts', () =>
    fixture(seed, async read => {
      const { rows, warnings, schema, source } = await run(read, {
        period: period('2026-10-01', '2027-01-01'), group_by: ['month'],
        metrics: ['orders', 'sales', 'paid_share', 'unit_price', 'month_sales', 'recent_clients', 'previous_sales', 'growth'],
      });
      assert.deepEqual(rows, [
        { month: '2026-10-01', orders: '1', sales: '30.01', paid_share: '1.00000000', unit_price: '30.01000000',
          month_sales: '30.01', recent_clients: '0', previous_sales: null, growth: null },
        { month: '2026-11-01', orders: '5', sales: '3.00', paid_share: '0.60000000', unit_price: '0.60000000',
          month_sales: '3.00', recent_clients: '4', previous_sales: '30.01', growth: '-0.90003332' },
        { month: '2026-12-01', orders: '1', sales: '5.00', paid_share: '1.00000000', unit_price: '5.00000000',
          month_sales: '5.00', recent_clients: '4', previous_sales: '3.00', growth: '0.66666667' },
      ]);
      assert.deepEqual(warnings, ['COVERAGE_UNKNOWN']);
      assert.equal(schema.find(c => c.name === 'month_sales').type, 'DECIMAL(38,2)');
      assert.equal(source.metrics.clients, 1);
    }));

  test(route + ' • empty buckets stay in the series and a missing 29 February stays null', () =>
    fixture(tables, async read => {
      const plan = { period: period('2028-02-28', '2028-03-02'), group_by: ['day'],
        metrics: ['orders', 'sales', 'last_year_orders', 'last_year_month_sales'] };
      const none = { orders: '0', sales: null, last_year_orders: '0', last_year_month_sales: null };
      assert.deepEqual((await run(read, plan)).rows, [{ day: '2028-02-28', ...none },
        { day: '2028-02-29', ...none, last_year_orders: null }, { day: '2028-03-01', ...none }]);
      const grouped = await run(read, { ...plan, group_by: ['region', 'day'] });
      assert.deepEqual(grouped.rows, []);
      assert.deepEqual(grouped.warnings, ['COVERAGE_UNKNOWN', 'EMPTY_POPULATION']);
    }));

  test(route + ' • a reused check changes the SQL, not the answer or the result cache', () =>
    fixture(seed, async read => {
      const plans = [
        { metrics: ['sales', 'clients'], group_by: ['region'] },
        { metrics: ['orders', 'per_unit'], group_by: ['region', 'status'], grouping: 'cube' },
        { metrics: ['growth'], group_by: ['region', 'month'] },
      ];
      const runtime = createAnalyticsRuntime({ cache_bytes: 1 << 20 });
      const statements = [];
      const counted = (sql, ...rest) => { statements.push(sql); return read(sql, ...rest); };
      const managed = runtime.host(host(counted, { reuse }));
      const input = plan => ({ ...common, ...plan });
      for (const plan of plans) {
        const { rows } = await analyze(model, input(plan), managed);
        assert.deepEqual(rows, (await run(read, plan)).rows);
      }
      const scans = statements.map(sql => /HAVING count\(\*\) > 1/.test(sql));
      assert.deepEqual(scans, [true, false, false]);
      const { checks, checks_reused } = runtime.health();
      assert.deepEqual({ checks, checks_reused }, { checks: 2, checks_reused: 4 });
      for (const plan of plans) assert.equal((await analyze(model, input(plan), managed)).cache, 'hit');
      assert.equal(statements.length, 3);
    }));
}

test('rollup answers equal fact answers over generated plans, filters, periods and windows', async t => {
  const pick = (list, n) => list.toSorted(() => random() - 0.5).slice(0, n);
  let state = 20261216;
  const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
  const rows = Array.from({ length: 400 }, (_, i) => {
    const day = Math.floor(random() * 500);
    const value = (choices) => choices[Math.floor(random() * choices.length)];
    return `('cedar', ${i}, ${value(["'A'", "'a'", "'B'", "'missing'", 'NULL'])},
      ${random() < 0.05 ? 'NULL' : `TIMESTAMP '2025-09-01' + INTERVAL ${day} DAY + INTERVAL ${Math.floor(random() * 86400)} SECOND`},
      ${value(['NULL', '0.10', '-3.37', '9007199254740993.12'])}, ${value(['NULL', '0', '3', '-3', '9007199254740993'])},
      ${value(["'paid'", "'PAID'", "'void'"])}, ${random() < 0.9})`;
  });
  const sql = tables + `INSERT INTO accounts VALUES ('cedar','A','West'),('cedar','a',NULL),('cedar','B','東');
    INSERT INTO orders VALUES ${rows.join(',')};`;
  const periods = [undefined, period('2025-11-01', '2026-04-01'), period('2026-01-01', '2027-01-01'),
    period('2026-01-12', '2026-02-09'), period('2030-01-01', '2030-03-01')];
  const filters = [[], [{ dimension: 'region', op: 'eq', value: '東' }], [{ dimension: 'status', op: 'neq', value: 'paid' }],
    [{ dimension: 'region', op: 'is_null' }], [{ dimension: 'month', op: 'lt', value: '2026-03-01' }]];
  const windows = ['month_sales', 'recent_price', 'previous_sales', 'growth', 'last_year_orders', 'last_year_month_sales'];
  await withFixture(engine, sql, async file => {
    const receipts = await withWriter(engine, file, async writer =>
      [await build(writer, 'daily'), await build(writer, 'clients')]);
    for (const [route, open] of Object.entries(routes)) await open(engine, file, async read => {
      const used = { daily: 0, clients: 0, facts: 0 };
      for (let i = 0; i < 300; i++) {
        const windowed = i % 3 === 0;
        const metrics = pick(model.rollups.daily.metrics, 1 + i % 4);
        const bucket = pick(windowed ? ['day', 'month', 'quarter', 'year'] : ['day', 'week', 'month', 'quarter', 'year'], 1);
        if (windowed) metrics.push(...pick(windows.filter(m => bucket[0] === 'day' || bucket[0] === 'month' || !/month/.test(m)), 2));
        if (i % 7 === 1) metrics.push('clients');
        const group_by = [...pick(['region', 'status'], i % 3), ...(windowed || random() < 0.6 ? bucket : [])];
        const grouping = !windowed && group_by.length ? pick(['detail', 'rollup', 'cube'], 1)[0] : 'detail';
        const plan = { metrics, group_by, grouping, filters: windowed ? filters[i % 4] : filters[i % 5],
          budget: { max_rows: 10_000, timeout_ms: 30_000 } };
        const range = windowed ? period('2026-01-01', '2027-01-01') : periods[i % periods.length];
        if (range) plan.period = range;
        const budget = { ...policy.budget, max_rows: 10_000, timeout_ms: 30_000, max_bytes: 1 << 24 };
        const ask = overrides => analyze(model, { ...unbounded, ...plan }, host(read, { budget, ...overrides }));
        const facts = await ask();
        const fast = await ask({ reuse, rollups: receipts });
        assert.deepEqual(fast.rows, facts.rows, route + ' ' + JSON.stringify(plan));
        assert.deepEqual(fast.schema, facts.schema);
        used[fast.acceleration.rollup ?? 'facts']++;
      }
      t.diagnostic(route + ' ' + JSON.stringify(used));
      assert.ok(used.daily > 100 && used.facts > 10);
      const distinct = { metrics: ['clients'], group_by: ['region', 'month'] };
      assert.equal((await run(read, distinct, { reuse, rollups: receipts })).acceleration.rollup, 'clients');
      for (const coarser of [{ group_by: ['month'] }, { group_by: ['region', 'quarter'] },
        { group_by: ['region', 'month'], grouping: 'rollup' }]) {
        const result = await run(read, { ...distinct, ...coarser }, { reuse, rollups: receipts });
        assert.deepEqual(result.acceleration, { rollup: null, reason: 'NO_MATCH' });
      }
    });
  });
});

// DuckDB accepts a query whose alias hides a column and returns other numbers.
test('a fact column may have any name that the generated SQL uses', async t => {
  const required = type => ({ type, nullable: false });
  const metric = (aggregation, rest) => ({ version: 1, aggregation, unit: 'USD', ...rest });
  async function answers(column) {
    const dataset = registerDataset({
      dataset: 'facts_under_test', version: 1, grain: ['workspace_id', 'id'], time_field: 'at',
      columns: { workspace_id: required('VARCHAR'), id: required('BIGINT'), at: required('DATE'), part: required('INTEGER'),
        [column]: required('INTEGER') },
      dimensions: { part: { version: 1, column: 'part' }, on: { version: 1, column: 'at', bucket: 'day' },
        amount: { version: 1, column } },
      metrics: {
        total: metric('sum', { column }), mean: metric('avg', { column }), kinds: metric('count_distinct', { column }),
        share: metric('ratio', { numerator: { aggregation: 'sum', column, filter: { column, op: 'gt', value: '100' } },
          denominator: { aggregation: 'sum', column } }),
        to_date: metric('cumulative', { base: { metric: 'total', version: 1 }, window: { to_date: 'month' } }),
        before: metric('prior_period', { base: { metric: 'total', version: 1 }, offset: { unit: 'bucket', count: 1 } }),
      },
      rollups: { stored: { version: 1, dimensions: ['part', 'on'], metrics: ['total', 'mean', 'share'] } },
    });
    const sql = [];
    const results = [];
    await withFixture(engine, `CREATE TABLE facts_under_test AS SELECT 'cedar' AS workspace_id, i::BIGINT AS id,
      DATE '2025-11-01' + (i % 5)::INTEGER AS at, (i % 2)::INTEGER AS part, (100 + i)::INTEGER AS "${column}"
      FROM range(40) r(i)`, file => withWriter(engine, file, async writer => {
      const record = execute => (text, ...rest) => { sql.push(text); return execute(text, ...rest); };
      const grant = { ...policy, dataset, metrics: Object.keys(dataset.metrics), dimensions: Object.keys(dataset.dimensions),
        profiles: ['amount'], constraints: [{ column, op: 'lt', value: '138' }], reuse, read: record(writer.execute) };
      const owner = overrides => ({ authorize: () => ({ ...grant, ...overrides }) });
      const receipt = await buildRollup(dataset, { rollup: 'stored', budget: { max_rows: 100, timeout_ms: 5000 } },
        owner({ transaction: (work, signal) => writer.transaction(execute => work(record(execute)), signal) }));
      const request = { ...unbounded, dataset: 'facts_under_test', version: 1, period: november };
      for (const rollups of [undefined, [receipt]]) {
        for (const plan of [{ metrics: ['total', 'mean', 'share'], group_by: ['part'], grouping: 'rollup' },
          { metrics: ['total', 'to_date', 'before'], group_by: ['on', 'part'] },
          { metrics: ['kinds', 'total'], group_by: ['part'], filters: [{ dimension: 'amount', op: 'gt', value: '101' }] }]) {
          results.push((await analyze(dataset, { ...request, ...plan }, owner({ rollups }))).rows);
        }
      }
      assert.deepEqual(results.slice(3), results.slice(0, 3), column);
      const { field, ...profile } = await profileDataset(dataset, { ...request, field: 'amount' }, owner());
      results.push(profile.rows ?? profile.values);
    }));
    assert.ok(results.every(Array.isArray));
    return { sql, results };
  }
  const plain = await answers('zz_amount');
  const names = new Set(plain.sql.join('\n').replaceAll(/'[^']*'/g, '').match(/\b[a-z][a-z0-9_]*\b/g));
  for (const taken of ['workspace_id', 'grouping_id', 'id', 'at', 'part', 'zz_amount']) names.delete(taken);
  for (const name of names) assert.deepEqual((await answers(name)).results, plain.results, name);
  t.diagnostic(`${names.size} names`);
  assert.ok(names.size > 40 && ['facts', 'population', 'bucket', 'p0', 'v0', 'k0'].every(name => names.has(name)));
});

test('a rollup serves only its own snapshot, row policy, caller and model', async () => {
  await withFixture(engine, seed, file => withWriter(engine, file, async writer => {
    const daily = await build(writer, 'daily');
    const plan = { metrics: ['sales'], group_by: ['region'] };
    const grant = { reuse, rollups: [daily] };
    const ask = async overrides => run(writer.execute, plan, { ...grant, ...overrides });
    assert.deepEqual((await ask()).acceleration, { rollup: 'daily', version: 1 });
    const stale = { rollup: null, reason: 'STALE' };
    for (const overrides of [
      { constraints: [{ column: 'status', op: 'eq', value: 'paid' }] },
      { workspace_id: 'CEDAR' }, { snapshot: { ...policy.snapshot, id: 'nov-8' } },
      ...Object.keys(reuse).map(key => ({ reuse: { ...reuse, [key]: 'other' } })),
    ]) {
      const result = await ask(overrides);
      assert.deepEqual(result.acceleration, stale, JSON.stringify(overrides));
      assert.deepEqual(result.rows, (await run(writer.execute, plan, { ...overrides, rollups: undefined })).rows);
    }
    // Without the row policy this caller sees a duplicate key. The rollup must not hide it.
    await assert.rejects(ask({ constraints: [] }), { code: 'INVALID_GRAIN' });
    const shared = await build(writer, 'daily', {}, { shared: true, replaces: [daily] });
    const other = { rollups: [shared], reuse: { ...reuse, principal_id: 'p2' } };
    assert.equal((await ask(other)).acceleration.rollup, 'daily');
    assert.deepEqual((await ask({ ...other, workspace_id: 'CEDAR' })).acceleration, stale);
    assert.deepEqual((await ask()).acceleration, { rollup: null, reason: 'UNAVAILABLE' });
    assert.equal((await ask()).rows.length, 3);
    for (const overrides of [{ metrics: ['orders'] }, { dimensions: [] }, { reuse: undefined }, { rollups: [{ ...daily, id: 'x' }] },
      { rollups: [{ ...daily, rows: -1 }] }]) await assert.rejects(ask(overrides), { code: 'ACCESS_DENIED' });
    assert.deepEqual((await ask({ rollups: [] })).acceleration, { rollup: null, reason: 'NOT_BUILT' });
    assert.equal('acceleration' in await ask({ rollups: undefined }), false);
  }));
});

test('a failed, oversized or interrupted build publishes nothing and keeps the previous rollup', async () => {
  await withFixture(engine, seed, file => withWriter(engine, file, async writer => {
    const daily = await build(writer, 'daily');
    const stored = async () => (await writer.execute(
      "SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'akidb_a_%' ORDER BY 1")).map(r => r.table_name);
    const before = await stored();
    const next = { reuse: { ...reuse, data_revision: '2' } };
    const budget = { max_rows: 2, timeout_ms: 5000 };
    await assert.rejects(build(writer, 'daily', next, { budget, replaces: [daily] }), { code: 'LIMIT_EXCEEDED' });
    for (let stop = 1; stop <= 4; stop++) {
      const transaction = work => writer.transaction(execute => {
        let count = 0;
        return work(async (...args) => {
          const rows = await execute(...args);
          if (++count === stop) throw new Error('lost owner');
          return rows;
        });
      });
      await assert.rejects(build(writer, 'daily', { ...next, transaction }, { replaces: [daily] }));
      assert.deepEqual(await stored(), before);
    }
    // A receipt for another rollup is a mistake. Dropping its table would lose it.
    const clients = await build(writer, 'clients');
    await assert.rejects(build(writer, 'daily', next, { replaces: [daily, clients] }), { code: 'INVALID_REQUEST' });
    assert.equal((await stored()).length, before.length + 1);
    await writer.execute(`DROP TABLE main."akidb_a_${clients.id.slice(0, 40)}"`);
    assert.deepEqual(await stored(), before);
    await writer.execute("INSERT INTO orders VALUES ('cedar',3,'A','2026-11-02',1,1,'paid',true)");
    await assert.rejects(build(writer, 'daily', next), { code: 'INVALID_GRAIN' });
    assert.deepEqual(await stored(), before);
    const controller = new AbortController();
    const cancelled = { ...host(() => {}, { reuse, transaction: work => writer.transaction(execute =>
      work(async (...args) => { controller.abort(); return execute(...args); })) }), signal: controller.signal };
    await assert.rejects(buildRollup(model, { rollup: 'daily', budget: { max_rows: 99, timeout_ms: 5000 } }, cancelled),
      { code: 'CANCELLED' });
    assert.deepEqual(await stored(), before);
  }));
});

test('a committed rollup build returns its receipt after cancellation or timeout during commit', async () => {
  await withFixture(engine, seed, file => withWriter(engine, file, async writer => {
    const stored = async id => (await writer.execute(
      'SELECT table_name FROM information_schema.tables WHERE table_name = ?',
      [`akidb_a_${id.slice(0, 40)}`])).map(row => row.table_name);

    async function buildDuringCommit({ rollup, mode }) {
      const controller = new AbortController();
      const runtime = createAnalyticsRuntime();
      const commitStarted = Promise.withResolvers();
      const release = Promise.withResolvers();
      let transactionSignal;
      const transaction = async (work, signal) => {
        transactionSignal = signal;
        await writer.execute('BEGIN');
        try {
          const value = await work(writer.execute);
          commitStarted.resolve();
          await release.promise;
          await writer.execute('COMMIT');
          return value;
        } catch (error) {
          await writer.execute('ROLLBACK');
          throw error;
        }
      };
      const owner = {
        authorize: () => ({ ...policy, ...everything, read: () => assert.fail('a build reads inside its transaction'),
          reuse, transaction }),
      };
      if (mode === 'abort') owner.signal = controller.signal;
      const host = mode === 'abort' ? runtime.host(owner) : owner;
      const request = { rollup, budget: { max_rows: 1000, timeout_ms: mode === 'timeout' ? 1000 : 5000 } };
      const pending = buildRollup(model, request, host).then(value => ({ value }), error => ({ error }));
      try {
        await commitStarted.promise;
        if (mode === 'abort') controller.abort();
        else {
          if (!transactionSignal.aborted) {
            await new Promise(resolve => transactionSignal.addEventListener('abort', resolve, { once: true }));
          }
        }
        assert.equal(transactionSignal.aborted, true);
        release.resolve();
        const outcome = await pending;
        assert.equal(outcome.error, undefined, outcome.error?.message);
        const receipt = outcome.value;
        assert.equal(receipt.rollup, rollup);
        assert.deepEqual(await stored(receipt.id), [`akidb_a_${receipt.id.slice(0, 40)}`]);
        if (mode === 'abort') {
          assert.deepEqual(getEventListeners(controller.signal, 'abort'), []);
          assert.deepEqual(
            (() => { const { active, queued, completed, failed, cancelled, timed_out } = runtime.health();
              return { active, queued, completed, failed, cancelled, timed_out }; })(),
            { active: 0, queued: 0, completed: 1, failed: 0, cancelled: 0, timed_out: 0 });
        }
        return receipt;
      } finally {
        release.resolve();
        await runtime.close();
      }
    }

    await buildDuringCommit({ rollup: 'daily', mode: 'abort' });
    await buildDuringCommit({ rollup: 'clients', mode: 'timeout' });
  }));
});

test('a build whose COMMIT stalls or fails after the deadline ends with a bounded, accurate result', async () => {
  await withFixture(engine, seed, file => withWriter(engine, file, async writer => {
    async function stalledCommit(finish) {
      const commitStarted = Promise.withResolvers();
      const release = Promise.withResolvers();
      const settled = Promise.withResolvers();
      let transactionSignal;
      const transaction = async (work, signal) => {
        transactionSignal = signal;
        await writer.execute('BEGIN');
        try {
          const value = await work(writer.execute);
          commitStarted.resolve();
          await release.promise;
          return await finish(value);
        } catch (error) {
          await writer.execute('ROLLBACK');
          throw error;
        } finally {
          settled.resolve();
        }
      };
      const host = { authorize: () => ({ ...policy, ...everything,
        read: () => assert.fail('a build reads inside its transaction'), reuse, transaction }) };
      const started = performance.now();
      const pending = buildRollup(model, { rollup: 'daily', budget: { max_rows: 1000, timeout_ms: 1000 } }, host)
        .then(value => ({ value }), error => ({ error }));
      await commitStarted.promise;
      if (!transactionSignal.aborted) {
        await new Promise(resolve => transactionSignal.addEventListener('abort', resolve, { once: true }));
      }
      return { pending, release, started, settled: settled.promise };
    }

    // A COMMIT that never settles: the call ends one extra budget after the deadline.
    const stalled = await stalledCommit(async () => { throw new Error('the commit was abandoned'); });
    const outcome = await stalled.pending;
    const elapsed = performance.now() - stalled.started;
    assert.equal(outcome.error?.code, 'TIMEOUT');
    assert.ok(elapsed < 5_000, `waited ${elapsed} ms for a stalled commit`);
    stalled.release.resolve();
    await stalled.settled;

    // A COMMIT that fails after the deadline reports its own error, not TIMEOUT.
    const failed = await stalledCommit(async () => { throw new Error('commit failed on disk'); });
    failed.release.resolve();
    const failure = await failed.pending;
    await failed.settled;
    assert.equal(failure.error?.message, 'commit failed on disk');
  }));
});

test('a cached analytics runtime admits rollup builds and caches subsequent reads', async () => {
  await withFixture(engine, seed, file => withWriter(engine, file, async writer => {
    const runtime = createAnalyticsRuntime({ cache_bytes: 256 * 1024 });
    let rollups;
    let builds = 0;
    const owner = runtime.host({
      authorize(_plan, _signal, operation) {
        const grant = { ...policy, ...everything, read: writer.execute, reuse };
        if (operation !== 'build') return { ...grant, rollups };
        return { ...grant, transaction(work, signal) {
          assert.equal(runtime.health().active, 1);
          builds++;
          return writer.transaction(work, signal);
        } };
      },
    });
    try {
      const request = { rollup: 'daily', budget: { max_rows: 1000, timeout_ms: 5000 } };
      rollups = [await buildRollup(model, request, owner)];
      assert.deepEqual(await buildRollup(model, request, owner), rollups[0]);
      assert.equal(builds, 2);
      assert.equal(runtime.health().cache_entries, 0);
      const plan = { ...unbounded, group_by: ['region'], metrics: ['sales'] };
      const first = await analyze(model, plan, owner);
      const second = await analyze(model, plan, owner);
      assert.equal(first.acceleration.rollup, 'daily');
      assert.equal(first.cache, 'miss');
      assert.equal(second.cache, 'hit');
      assert.deepEqual(second.rows, first.rows);
    } finally {
      await runtime.close();
    }
  }));
});

test('checks are scoped to row policy, retired on change and never kept after a failure', async () => {
  const duplicate = seed + "INSERT INTO orders VALUES ('cedar',4,'A','2026-11-03',1,1,'paid',false);";
  await withFixture(engine, duplicate, file => withWriter(engine, file, async ({ execute }) => {
    const runtime = createAnalyticsRuntime();
    let scans = 0;
    const read = (sql, bindings) => { scans += /HAVING count/.test(sql); return execute(sql, bindings); };
    const ask = overrides => analyze(model, { ...common, metrics: ['orders'], group_by: [] },
      runtime.host(host(read, { reuse, ...overrides })));
    const scanned = async overrides => { scans = 0; await ask(overrides); return scans; };
    assert.equal(await scanned(), 1);
    assert.equal(await scanned(), 0);
    for (let i = 0; i < 2; i++) await assert.rejects(ask({ constraints: [] }), { code: 'INVALID_GRAIN' });
    assert.equal(await scanned(), 0);
    for (const [key, value] of Object.entries(reuse)) {
      assert.equal(await scanned({ reuse: { ...reuse, [key]: value + '-next' } }), 1, key);
    }
    assert.equal(await scanned({ snapshot: { ...policy.snapshot, id: 'other' } }), 1);
    const changed = registerDataset({ ...metricDefinition, version: 8 });
    scans = 0;
    await analyze(changed, { ...common, version: 8, metrics: ['orders'], group_by: [] },
      runtime.host(host(read, { reuse, dataset: changed })));
    assert.equal(scans, 1);
    await scanned();
    runtime.clear();
    assert.equal(await scanned(), 1);
    await assert.rejects(ask({ dataset: registerDataset(definition) }), { code: 'ACCESS_DENIED' });
    assert.equal(await scanned(), 1);
    assert.equal(await scanned({ reuse: undefined }), 1);
    assert.equal(await scanned({ reuse: undefined }), 1);
  }));
});
