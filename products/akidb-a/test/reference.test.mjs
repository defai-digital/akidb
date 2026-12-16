// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  agentRuns, analyze, analyzeRuns, buildRollup, createAnalyticsRuntime, profileDataset, profileRuns, registerDataset,
} from 'akidb-a';
import { definition, permit, policy, tables } from './support/catalog.mjs';
import { loadEngine, withDirect, withFixture, withOwner, withWriter } from './support/duckdb.mjs';
import { executable, withServer } from './support/mcp.mjs';
import { host, request, seed, snapshot, table } from './support/runs.mjs';

const compareOwner = Boolean(process.env.AX_BI_ROOT);
const engine = loadEngine(compareOwner);
const routes = compareOwner ? [withDirect, withOwner] : [withDirect];

test('public metric definition and executable examples agree with the SDK', async () => {
  const path = new URL('../../../docs/product/akidb-a-prd.md', import.meta.url);
  const doc = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
  const definition = doc.match(/```yaml\n(metric: success_rate\n[\s\S]*?)\n```/)[1].split('\n');
  const metric = agentRuns.metrics.success_rate;
  const fields = {
    metric: 'success_rate', version: metric.version, source: agentRuns.dataset, grain: agentRuns.grain,
    eligible_outcomes: agentRuns.eligible_outcomes, numerator: metric.numerator,
    denominator: metric.denominator, aggregation: metric.aggregation,
    zero_denominator: metric.zero_denominator, unit: metric.unit, result_type: JSON.stringify(metric.type),
    rounding: metric.rounding, time_field: agentRuns.time_field, timezone: agentRuns.timezone,
    dimensions: agentRuns.dimensions,
  };
  const lines = Object.entries(fields).map(([key, value]) =>
    key + ': ' + (Array.isArray(value) ? '[' + value.join(', ') + ']' : value));
  assert.deepEqual(definition.sort(), lines.sort());
  const examples = doc.split('## 8. ')[1].split('## 9. ')[0];
  const [input, expected] = [...examples.matchAll(/```json\n([\s\S]*?)\n```/g)].map(m => JSON.parse(m[1]));
  const expectedTotal = JSON.parse(examples.match(/`(\{"success_rate":[^`]*\})`/)[1]);
  assert.deepEqual(expectedTotal, { success_rate: '0.20000000', run_count: '10' });
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const rollup = JSON.parse(readme.match(/```json\n([\s\S]*?)\n```/)[1]);
  await withFixture(engine, seed, async file => {
    for (const open of routes) await open(engine, file, async read => {
      const grouped = await analyzeRuns(input, host(read));
      assert.deepEqual(grouped.rows, expected);
      const total = await analyzeRuns({ ...input, group_by: [] }, host(read));
      assert.deepEqual(total.rows, [expectedTotal]);
      const allLevels = await analyzeRuns({ ...input, rollup: true }, host(read));
      assert.deepEqual(allLevels.rows, rollup);
    });
  });
});

test('run metrics and profiles match an independent Python reference on shuffled histories', async t => {
  const script = fileURLToPath(new URL('./support/history.py', import.meta.url));
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const { rows, cases, profiles } = JSON.parse(execFileSync(python, ['-B', script], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  }));
  assert.equal(cases.length, 992);
  assert.equal(profiles.length, 96);
  async function initialize(connection) {
    (await connection.run(table)).closeSync();
    for (let start = 0; start < rows.length; start += 80) {
      const batch = rows.slice(start, start + 80);
      const sql = batch.map(() => '(?, ?, ?::BIGINT, ?, ?, ?::TIMESTAMP, ?)').join(', ');
      const bindings = batch.flatMap(([workspace, run, revision, ...values]) =>
        [workspace, run, BigInt(revision), ...values]);
      (await connection.run('INSERT INTO agent_runs VALUES ' + sql, bindings)).closeSync();
    }
  }
  await withFixture(engine, initialize, async file => {
    for (const open of routes) await open(engine, file, async read => {
      let checked = 0;
      function grant({ workspace, cutoff, partitions }) {
        return host(read, {
          workspace_id: workspace, run_partitions: partitions,
          snapshot: { ...snapshot, cutoff_revision: BigInt(cutoff) },
        });
      }
      for (const [i, check] of cases.entries()) {
        const result = await analyzeRuns({ ...request, ...check.plan }, grant(check));
        assert.deepEqual(result.rows, check.expected, `${open.name}, case ${i}, cutoff ${check.cutoff}`);
        checked += result.rows.length;
      }
      const { dataset, mode, budget } = request;
      for (const [i, check] of profiles.entries()) {
        const result = await profileRuns({ dataset, mode, budget, ...check.plan }, grant(check));
        const label = `${open.name}, profile ${i}, cutoff ${check.cutoff}`;
        assert.deepEqual(result.rows, check.expected, label);
        assert.deepEqual(result.profile, check.summary, label);
        assert.deepEqual(result.warnings, check.warnings, label);
      }
      t.diagnostic(`${open.name} verified ${cases.length} plans (${checked} rows) and ${profiles.length} profiles from ${rows.length} deliveries`);
    });
  });
});

// Load generated catalog rows through typed parameters.
const catalogRows = (accounts, orders) => async connection => {
  (await connection.run(tables)).closeSync();
  const tuples = accounts.map(() => '(?, ?, ?)').join(', ');
  (await connection.run('INSERT INTO accounts VALUES ' + tuples, accounts.flat())).closeSync();
  for (let start = 0; start < orders.length; start += 50) {
    const batch = orders.slice(start, start + 50);
    const sql = batch.map(() => '(?, ?::BIGINT, ?, ?::TIMESTAMP, ?::DECIMAL(24,2), ?::BIGINT, ?, ?)').join(', ');
    const bindings = batch.flatMap(([workspace, id, account, at, price, quantity, status, visible]) =>
      [workspace, BigInt(id), account, at, price, quantity === null ? null : BigInt(quantity), status, visible]);
    (await connection.run('INSERT INTO orders VALUES ' + sql, bindings)).closeSync();
  }
};

function catalogReference() {
  const script = fileURLToPath(new URL('./support/catalog-reference.py', import.meta.url));
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const { seed, accounts, orders, cases, profiles } = JSON.parse(execFileSync(python, ['-B', script], {
    encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
  }));
  assert.equal(cases.length, 120);
  assert.equal(profiles.length, 18);
  const declared = {
    ...definition,
    metrics: {
      ...definition.metrics,
      paid_per_unit: { ...definition.metrics.per_unit, filter: definition.metrics.paid.filter },
      units_per_usd: { version: 1, aggregation: 'ratio_of_sums', unit: 'units/USD',
        numerator: 'quantity', denominator: 'amount' },
    },
  };
  return { seed, accounts, orders, cases, profiles, declared, model: registerDataset(declared) };
}

test('seeded catalog matches independent Decimal aggregates, exact top K and typed profiles', async t => {
  const { seed, accounts, orders, cases, profiles, model } = catalogReference();
  await withFixture(engine, catalogRows(accounts, orders), async file => {
    for (const open of routes) await open(engine, file, async read => {
      let evaluated = 0;
      let returned = 0;
      let frequencies = 0;
      const runtime = createAnalyticsRuntime();
      const reuse = { principal_id: 'reference', policy_version: '1', source_version: '1', data_revision: String(seed) };
      const stable = ({ query_id, elapsed_ms, ...result }) => result;
      for (const [i, check] of [...cases, ...profiles].entries()) {
        const { workspace, plan } = check;
        const label = `${open.name}, seed ${seed}, workspace ${workspace}, case ${i}`;
        const scans = [];
        const observed = (sql, ...rest) => {
          scans.push(/HAVING count\(\*\) > 1/.test(sql));
          return read(sql, ...rest);
        };
        const grant = permit(observed, { dataset: model, workspace_id: workspace, metrics: Object.keys(model.metrics), reuse });
        const input = { dataset: model.dataset, version: model.version, mode: 'exact', ...plan,
          budget: { timeout_ms: 5000, max_rows: plan.top_k?.limit ?? 1000 } };
        const operation = plan.field ? profileDataset : analyze;
        const result = await operation(model, input, grant);
        runtime.clear();
        for (const mode of ['first check', 'reused check']) {
          assert.deepEqual(stable(await operation(model, input, runtime.host(grant))), stable(result), `${label}, ${mode}`);
        }
        assert.deepEqual(scans, [true, true, false], label);
        assert.deepEqual(result.rows, check.expected, label);
        assert.deepEqual(result.warnings, check.warnings, label);
        assert.equal(result.exact, true, label);
        const joined = (plan.group_by ?? [plan.field]).includes('region') ||
          plan.filters?.some(filter => filter.dimension === 'region');
        assert.deepEqual(result.source.relationships, joined ? { account: 2 } : {}, label);
        if (plan.field) {
          assert.deepEqual(result.profile, check.summary, label);
          frequencies += result.rows.length;
        } else {
          assert.equal(result.groups_evaluated, check.evaluated, label);
          evaluated += result.groups_evaluated;
          returned += result.rows.length;
        }
      }
      t.diagnostic(`${open.name} catalog seed ${seed} verified ${cases.length} plans (${evaluated} evaluated, ` +
        `${returned} returned) and ${profiles.length} profiles (${frequencies} frequencies) in all three check modes`);
    });
  });
});

test('the MCP server and the command return the SDK answer for every catalog plan', async t => {
  const { accounts, orders, cases, profiles, declared, model } = catalogReference();
  const command = promisify(execFile);
  await withFixture(engine, catalogRows(accounts, orders), file => withDirect(engine, file, async read => {
    let compared = 0;
    let reading;
    for (const workspace of new Set(cases.map(check => check.workspace))) {
      const granted = { workspace_id: workspace, metrics: Object.keys(model.metrics) };
      const path = join(dirname(file), 'policy.json');
      await writeFile(path, JSON.stringify({ ...policy, ...granted, model: declared }));
      const plans = [...cases, ...profiles].filter(check => check.workspace === workspace).map(check => check.plan);
      await withServer(file, path, server => Promise.all(Array.from({ length: 4 }, async () => {
        for (let plan = plans.pop(); plan; plan = plans.pop()) {
          const budget = { timeout_ms: 5000, max_rows: plan.top_k?.limit ?? 1000 };
          const request = { dataset: model.dataset, version: model.version, mode: 'exact', ...plan, budget };
          const operation = plan.field ? profileDataset : analyze;
          const expected = await operation(model, request, permit(async (...args) => {
            while (reading) await reading;
            reading = read(...args).finally(() => { reading = undefined; });
            return reading;
          }, { ...granted, dataset: model }));
          const { field, ...shared } = plan;
          const { structuredContent: served } = await (field
            ? server.call('profile_dimension', { ...shared, dimension: field, budget })
            : server.call('query_metrics', { ...shared, budget }));
          const run = command(process.execPath, [executable, field ? 'profile' : 'analyze', '--database', file, '--policy', path]);
          run.child.stdin.end(JSON.stringify(request));
          for (const actual of [served, JSON.parse((await run).stdout)]) {
            for (const key of ['schema', 'rows', 'source', 'warnings', 'profile', 'groups_evaluated']) {
              assert.deepEqual(actual[key], JSON.parse(JSON.stringify(expected))[key], key + ' ' + JSON.stringify(plan));
            }
          }
          compared++;
        }
      })));
    }
    assert.equal(compared, cases.length + profiles.length);
    t.diagnostic(`MCP and command results equal the SDK for ${compared} plans`);
  }));
});

test('composite and windowed metrics match an independent exact reference, from facts and from rollups', async t => {
  const script = fileURLToPath(new URL('./support/metrics-reference.py', import.meta.url));
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const { seed, accounts, orders, metrics, dimensions, cases } = JSON.parse(execFileSync(python, ['-B', script], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  }));
  assert.equal(cases.length, 222);
  const stored = Object.keys(definition.metrics).filter(name => name !== 'clients');
  const model = registerDataset({
    ...definition, metrics: { ...definition.metrics, ...metrics }, dimensions: { ...definition.dimensions, ...dimensions },
    rollups: { daily: { version: 1, dimensions: ['region', 'account', 'status', 'day'],
      metrics: [...stored, 'paid_ratio', 'paid_per_order', 'paid_to_sales'] } },
  });
  const granted = { dataset: model, metrics: Object.keys(model.metrics), dimensions: Object.keys(model.dimensions) };
  const reuse = { principal_id: 'p', policy_version: '1', source_version: '1', data_revision: '1' };
  await withFixture(engine, catalogRows(accounts, orders), async file => {
    const rollups = await withWriter(engine, file, async ({ transaction }) => {
      const receipts = {};
      for (const workspace_id of new Set(cases.map(check => check.workspace))) {
        receipts[workspace_id] = [await buildRollup(model, { rollup: 'daily', budget: { max_rows: 1000, timeout_ms: 5000 } },
          permit(async () => [], { ...granted, workspace_id, reuse, transaction }))];
      }
      return receipts;
    });
    for (const open of routes) await open(engine, file, async read => {
      let returned = 0;
      let accelerated = 0;
      for (const [i, { workspace, plan, expected }] of cases.entries()) {
        const input = { dataset: model.dataset, version: model.version, mode: 'exact', ...plan,
          budget: { timeout_ms: 5000, max_rows: 1000 } };
        const label = `${open.name}, seed ${seed}, workspace ${workspace}, case ${i}`;
        for (const overrides of [{}, { reuse, rollups: rollups[workspace] }]) {
          const result = await analyze(model, input, permit(read, { ...granted, workspace_id: workspace, ...overrides }));
          assert.deepEqual(result.rows, expected, label);
          accelerated += result.acceleration?.rollup === 'daily';
        }
        returned += expected.length;
      }
      assert.ok(accelerated > 30);
      t.diagnostic(`${open.name} verified ${cases.length} plans (${returned} rows), ${accelerated} of them also from a rollup`);
    });
  });
});

test('all DECIMAL(p,p) scales match Python Decimal for aggregates, profiles, ranks and filters', async t => {
  const script = fileURLToPath(new URL('./support/decimal-reference.py', import.meta.url));
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const cases = JSON.parse(execFileSync(python, ['-B', script], { encoding: 'utf8' }));
  assert.equal(cases.length, 38);
  const metric = aggregation => ({ version: 1, aggregation, column: 'x', unit: 'rate' });
  const ratio = (numerator, denominator) =>
    ({ version: 1, aggregation: 'ratio_of_sums', numerator, denominator, unit: 'ratio' });
  const models = cases.map((_, i) => {
    const decimal = { type: `DECIMAL(${i + 1},${i + 1})`, nullable: true };
    return registerDataset({
      dataset: 'rates_' + (i + 1), version: 1, grain: ['workspace_id', 'label'],
      columns: { workspace_id: definition.columns.workspace_id, label: definition.columns.status,
        x: decimal, y: decimal, q: definition.columns.order_id },
      dimensions: { x: { column: 'x', version: 1 }, label: { column: 'label', version: 1 } },
      metrics: { n: definition.metrics.orders, dx: metric('count_distinct'), lo: metric('min'),
        hi: metric('max'), total: metric('sum'), mean: metric('avg'),
        xy: ratio('x', 'y'), yx: ratio('y', 'x'), xq: ratio('x', 'q'), qx: ratio('q', 'x') },
    });
  });
  async function initialize(connection) {
    for (const [i, { inputs }] of cases.entries()) {
      const { dataset, columns } = models[i];
      (await connection.run(`CREATE TABLE ${dataset}(workspace_id VARCHAR, label VARCHAR,
        x ${columns.x.type}, y ${columns.y.type}, q BIGINT)`)).closeSync();
      const tuples = inputs.map(() => "('cedar', ?, ?, ?, ?)").join(', ');
      (await connection.run(`INSERT INTO ${dataset} VALUES ${tuples}`, inputs.flat())).closeSync();
    }
  }
  await withFixture(engine, initialize, async file => {
    for (const open of routes) await open(engine, file, async read => {
      for (const [i, { total, groups, labels, ranks }] of cases.entries()) {
        const model = models[i];
        const label = `${open.name}, ${model.columns.x.type}`;
        const base = { dataset: model.dataset, version: 1, mode: 'exact', budget: { timeout_ms: 5000, max_rows: 20 } };
        const metrics = Object.keys(model.metrics);
        const grant = (constraints = []) => permit(read, { dataset: model, metrics, constraints,
          dimensions: ['x', 'label'], profiles: ['x', 'label'] });
        const query = async (options, constraints) =>
          (await analyze(model, { ...base, metrics, group_by: [], ...options }, grant(constraints))).rows;
        assert.deepEqual(await query({}), total, label);
        assert.deepEqual(await query({ group_by: ['x'] }), groups, label);
        const keys = groups.map(row => row.x);
        const profile = field => profileDataset(model, { ...base, field }, grant());
        const { rows, profile: summary } = await profile('x');
        assert.deepEqual(rows, keys.map(value => ({ value, frequency: '1' })), label);
        assert.deepEqual(summary.range, { min: keys[0], max: keys[7] }, label);
        const quantiles = { method: 'nearest_rank', p25: keys[1], p50: keys[3], p75: keys[5] };
        assert.deepEqual(summary.quantiles, quantiles, label);
        assert.equal(summary.missing, '1', label);
        assert.deepEqual((await profile('label')).rows.map(row => row.value), labels, label);
        for (const [metric, limit] of [['mean', 9], ['qx', 9], ['mean', 3]]) {
          const ranked = await query({ group_by: ['label'], metrics: [metric], top_k: { metric, limit } });
          assert.deepEqual(ranked, ranks[metric].slice(0, limit), label);
        }
        const count = { metrics: ['n'], group_by: ['x'] };
        const visible = await query(count, [{ column: 'x', op: 'eq', value: keys[6] }]);
        assert.deepEqual(visible, [{ x: keys[6], n: '1' }], label);
        for (const [dimension, value] of [['label', '.50'], ['x', keys[0]]]) {
          const filters = [{ dimension, op: 'eq', value }];
          const filtered = await query({ ...count, group_by: [dimension], filters });
          assert.deepEqual(filtered, [{ [dimension]: value, n: '1' }], label);
        }
      }
      t.diagnostic(`${open.name} verified ${cases.length} full-scale decimal types`);
    });
  });
});
