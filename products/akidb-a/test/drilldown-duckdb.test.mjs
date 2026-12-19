// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { registerDataset, startAnalysis } from 'akidb-a';
import { validateAnalysisSession } from '../src/analysis-contracts.mjs';
import { loadEngine, withDirect, withFixture, withOwner } from './support/duckdb.mjs';

const required = type => ({ type, nullable: false });
const salesDefinition = {
  dataset: 'sales', version: 1, grain: ['workspace_id', 'id'], time_field: 'sold_on',
  columns: { workspace_id: required('VARCHAR'), id: required('BIGINT'), sold_on: required('DATE'),
    region: { type: 'VARCHAR', nullable: true }, channel: required('VARCHAR'), product: required('VARCHAR'),
    secret: required('VARCHAR'), amount: required('DECIMAL(24,2)'), units: required('BIGINT'), paid: required('BOOLEAN') },
  dimensions: Object.fromEntries(['region', 'channel', 'product', 'secret'].map(column =>
    [column, { column, version: 1 }])),
  metrics: {
    orders: { aggregation: 'count', version: 1, unit: 'orders' },
    revenue: { aggregation: 'sum', column: 'amount', version: 1, unit: 'USD' },
    unit_price: { aggregation: 'ratio_of_sums', numerator: 'amount', denominator: 'units',
      version: 1, unit: 'USD/unit' },
  },
};
const model = registerDataset(salesDefinition);

const seed = `
CREATE TABLE sales AS
SELECT workspace_id COLLATE NOCASE AS workspace_id, row_number() OVER () AS id, sold_on::DATE AS sold_on,
       region::VARCHAR AS region, channel::VARCHAR AS channel, product::VARCHAR AS product,
       'not permitted'::VARCHAR AS secret, 1.05::DECIMAL(24,2) AS amount, units::BIGINT AS units, paid
FROM (VALUES
  ('cedar', '2026-01-01', NULL, '',      'Old', 1, 1, true),
  ('cedar', '2026-01-02', NULL, 'web',   'Web SKU', 1, 1, true),
  ('cedar', '2026-01-03', 'West', 'store', 'West SKU', 3, 1, true),
  ('cedar', '2026-01-04', NULL, '',      'Rose', 7, 2, true),
  ('cedar', '2026-01-05', NULL, 'web',   'Web SKU', 4, 1, true),
  ('cedar', '2026-01-06', 'East', 'store', 'East SKU', 1, 1, true),
  ('CEDAR', '2026-01-05', NULL, '', 'Foreign private SKU', 64, 1, true),
  ('cedar', '2026-01-05', NULL, '', 'Void private SKU', 64, 1, false),
  ('cedar', '2026-01-07', NULL, '', 'After period SKU', 64, 1, true)
) t(workspace_id, sold_on, region, channel, product, n, units, paid), LATERAL range(n);
`;

const dimensions = ['region', 'channel', 'product'];
const goal = {
  goal: 'diagnose_change', dataset: model.dataset, metric: 'revenue', drill_down: true,
  baseline_period: { start: '2026-01-01', end_exclusive: '2026-01-04' },
  period: { start: '2026-01-04', end_exclusive: '2026-01-07' },
  allowed_dimensions: dimensions, budget: { top_k: 1 },
};
const snapshot = {
  id: 'drill-sales', observed_at: '2026-01-07T00:00:01Z', complete: true,
  coverage: { start: goal.baseline_period.start, end_exclusive: goal.period.end_exclusive },
};
const grant = {
  dataset: model, workspace_id: 'cedar', metrics: Object.keys(model.metrics), dimensions, profiles: [],
  snapshot, constraints: [{ column: 'paid', op: 'eq', value: 'true' }],
  budget: { max_rows: 100, max_bytes: 65_536, timeout_ms: 5000 },
};
const pathFilters = {
  region: { dimension: 'region', op: 'is_null' },
  channel: { dimension: 'channel', op: 'eq', value: '' },
};
const traces = [
  [[], []], [[], []], [['region'], []], [['region'], []],
  [['channel'], [pathFilters.region]], [['channel'], [pathFilters.region]],
  [['product'], [pathFilters.region, pathFilters.channel]], [['product'], [pathFilters.region, pathFilters.channel]],
];

function owner(read, plans, amend = () => ({})) {
  return {
    allow_ratio_contributions: true,
    authorize(plan) {
      const { group_by, filters = [] } = plan;
      return {
        ...grant, ...amend(plan),
        read(...args) {
          plans.push([group_by, filters]);
          return read(...args);
        },
      };
    },
  };
}

const direct = loadEngine();
const routes = [['DuckDB', direct, withDirect]];
if (process.env.AX_BI_ROOT) routes.push(['AX BI chart-v1', loadEngine(true), withOwner]);
const withSales = (run, engine = direct, connect = withDirect, sql = seed) =>
  withFixture(engine, sql, file => connect(engine, file, run));
const run = async (request, host) => (await startAnalysis(model, request, host)).result;

function units(text) {
  return BigInt(text.replace('.', ''));
}

const groups = [{}, { region: null }, { region: null, channel: '' }, { region: null, channel: '', product: 'Rose' }];

// The exact paired ratios are 525/5 and 1260/19 cents per unit. Each child
// still uses those global totals; balancing allocates a quantum to NULL at
// level one, and the next level reconciles to that displayed parent.
const cases = [
  ['orders', ['7', '9', '6', '7'], ['-2', '3', '-1'], [9 / 7, 6 / 9, 7 / 6]],
  ['revenue', ['7.35', '9.45', '6.30', '7.35'], ['-2.10', '3.15', '-1.05'], [9 / 7, 6 / 9, 7 / 6]],
  ['unit_price', ['-0.38684211', '-0.30947369', '-0.42552632', '-0.38684211'],
    ['-0.07736842', '0.11605263', '-0.03868421'], [4 / 5, 11 / 8, 10 / 11]],
];
for (const [name, engine, connect] of routes) {
  for (const [metric, deltas, rests, shares] of cases) {
    test(name + ' reconciles nested ' + metric + ' contributions and remainders', async () => {
      await withSales(async read => {
        const executed = [];
        const session = await run({ ...goal, metric }, owner(read, executed));
        assert.equal(session.status, 'completed');
        const { claims, remainders, warnings, evidence, outcome } = session.result;
        assert.equal(outcome, 'verified');
        assert.deepEqual(executed, traces);
        assert.equal(session.budget_usage.queries, 8);
        assert.equal(session.budget_usage.depth, 3);
        assert.deepEqual(claims.map(claim => claim.group), groups);
        assert.deepEqual(claims.map(claim => claim.delta), deltas);
        assert.deepEqual(remainders.map(claim => claim.delta), rests);
        assert.deepEqual(remainders.map(claim => [claim.dimension, claim.omitted_groups]),
          [['region', 2], ['channel', 1], ['product', 1]]);
        assert.ok(warnings.includes('TOP_K_TRUNCATED'));
        assert.ok(!warnings.includes('INDEPENDENT_DIMENSION_BREAKDOWNS'));

        const byId = new Map(evidence.map(entry => [entry.evidence_id, entry]));
        assert.equal(byId.size, 8);
        assert.deepEqual([claims[0].total_delta, claims[0].contribution_share], [deltas[0], 1]);
        for (const [level, remainder] of remainders.entries()) {
          const parent = claims[level];
          const child = claims[level + 1];
          const parentId = level ? parent.claim_id : undefined;
          assert.equal(child.parent_claim_id, parentId);
          assert.equal(remainder.parent_claim_id, parentId);
          assert.equal(child.total_delta, parent.delta);
          assert.equal(remainder.total_delta, parent.delta);
          assert.equal(units(child.delta) + units(remainder.delta), units(parent.delta));
          assert.deepEqual(child.evidence_ids.slice(0, -2), parent.evidence_ids);
          assert.deepEqual(remainder.evidence_ids, child.evidence_ids);
          assert.deepEqual(child.evidence_ids.slice(-2).map(id => {
            const { dimension, window } = byId.get(id);
            return [dimension, window];
          }), [[dimensions[level], 'baseline'], [dimensions[level], 'assessment']]);
          assert.ok(Math.abs(child.contribution_share - shares[level]) < 1e-12);
          assert.ok(Math.abs(child.contribution_share + remainder.contribution_share - 1) < 1e-12);
        }
        assert.ok(claims.concat(remainders).every(claim => claim.type ===
          (metric === 'unit_price' ? 'ratio_contribution' : 'additive_contribution') && claim.causal_claim === false));
        assert.doesNotMatch(JSON.stringify(session),
          /private SKU|After period SKU|not permitted|workspace_id|\bpaid\b|\bSELECT\b|numerator|denominator/);
      }, engine, connect);
    });
  }
}

test('a tied ratio leader retaining the only display quantum stays eligible for drill-down', async () => {
  const data = seed + `
    DELETE FROM sales;
    INSERT INTO sales VALUES
      ('cedar', 1, '2026-01-01', 'a', 'offline', 'A', '', 3, 15000, true),
      ('cedar', 2, '2026-01-01', 'b', 'online',  'B', '', 2, 15000, true),
      ('cedar', 3, '2026-01-04', 'a', 'offline', 'A', '', 3, 14999, true),
      ('cedar', 4, '2026-01-04', 'b', 'online',  'B', '', 2, 14999, true);
  `;
  await withSales(async read => {
    for (const top_k of [1, 2, 10]) {
      const session = await run({ ...goal, metric: 'unit_price', budget: { top_k } }, owner(read, []));
      assert.equal(session.status, 'completed');
      assert.equal(session.budget_usage.queries, 8);
      assert.deepEqual(session.result.claims[1].group, { region: 'b' });
      assert.equal(session.result.claims[1].delta, '0.00000001');
      assert.equal(session.result.claims[1].contribution_share, 0.5);
      assert.deepEqual(session.result.claims.at(-1).group, { region: 'b', channel: 'online', product: 'B' });
      assert.equal(session.result.claims.at(-1).delta, '0.00000001');
    }
    const independent = await run({ ...goal, metric: 'unit_price', drill_down: false }, owner(read, []));
    assert.deepEqual(independent.result.claims[1].group, { region: 'a' });
    assert.equal(independent.result.claims[1].delta, '0.00000000');
  }, direct, withDirect, data);
});

test('a nonzero ratio below display precision stops with the exact-change warning', async () => {
  const data = seed + `
    DELETE FROM sales;
    INSERT INTO sales VALUES
      ('cedar', 1, '2026-01-01', 'a', 'offline', 'A', '', 3.00, 5000000, true),
      ('cedar', 2, '2026-01-04', 'a', 'offline', 'A', '', 3.01, 5000000, true);
  `;
  await withSales(async read => {
    for (const [options, warning] of [[{}, 'LEADER_BELOW_DISPLAY_PRECISION'],
      [{ max_branches: 2 }, 'NO_DISPLAYED_CONTRIBUTION']]) {
      const session = await run({ ...goal, metric: 'unit_price', ...options }, owner(read, []));
      assert.equal(session.status, 'completed');
      assert.equal(session.budget_usage.queries, 4);
      assert.equal(session.result.claims[1].delta, '0.00000000');
      assert.equal(session.result.claims[1].contribution_share, 1);
      assert.deepEqual(session.result.warnings, [warning]);
    }
  }, direct, withDirect, data);
});

test('preserve entrant and exit claims and follow dimensions in the requested order', async () => {
  await withSales(async read => {
    const request = { ...goal, allowed_dimensions: ['channel', 'region', 'product'], budget: { top_k: 10 } };
    const plans = [];
    const { result } = await run(request, owner(read, plans));
    assert.equal(result.outcome, 'verified');
    assert.equal(result.remainders, undefined);
    const productClaims = result.claims.filter(claim => Object.hasOwn(claim.group, 'product'));
    assert.deepEqual(productClaims.map(claim => [claim.group, claim.delta]), [
      [{ channel: '', region: null, product: 'Rose' }, '7.35'],
      [{ channel: '', region: null, product: 'Old' }, '-1.05'],
    ]);
    assert.deepEqual(plans.map(([group]) => group),
      [[], [], ['channel'], ['channel'], ['region'], ['region'], ['product'], ['product']]);
    assert.doesNotMatch(JSON.stringify(productClaims), /Web SKU|West SKU|East SKU|private SKU/);
  });
});

test('an authorized second branch reveals offsetting child changes outside the leading path', async () => {
  const sql = seed + `
    DELETE FROM sales;
    INSERT INTO sales VALUES
      ('cedar', 1, '2026-01-01', 'North', 'web', 'a', '', 100, 1, true),
      ('cedar', 2, '2026-01-04', 'North', 'web', 'a', '', 112, 1, true),
      ('cedar', 3, '2026-01-01', 'South', 'web', 'b', '', 100, 1, true),
      ('cedar', 4, '2026-01-04', 'South', 'web', 'b', '', 130, 1, true),
      ('cedar', 5, '2026-01-01', 'South', 'store', 'c', '', 100, 1, true),
      ('cedar', 6, '2026-01-04', 'South', 'store', 'c', '', 76, 1, true),
      ('CEDAR', 7, '2026-01-04', 'South', 'foreign', 'foreign', '', 500, 1, true),
      ('cedar', 8, '2026-01-04', 'South', 'void', 'void', '', 500, 1, false);
  `;
  await withSales(async read => {
    const request = { ...goal, allowed_dimensions: ['region', 'channel'], budget: { top_k: 2 } };
    const originalPlans = [];
    const leading = await run(request, owner(read, originalPlans));
    assert.equal(leading.status, 'completed');
    assert.deepEqual(leading.result.claims.map(({ group, delta }) => [group, delta]), [
      [{}, '18.00'], [{ region: 'North' }, '12.00'], [{ region: 'South' }, '6.00'],
      [{ region: 'North', channel: 'web' }, '12.00'],
    ]);
    assert.deepEqual(originalPlans.slice(-2), Array.from({ length: 2 }, () => [
      ['channel'], [{ dimension: 'region', op: 'eq', value: 'North' }],
    ]));
    assert.equal(leading.budget_usage.queries, 6);

    const secondPlans = [];
    const second = await run({ ...request, allowed_dimensions: ['channel'] }, owner(read, secondPlans, () => ({
      constraints: [...grant.constraints, { column: 'region', op: 'eq', value: 'South' }],
    })));
    assert.equal(second.status, 'completed');
    assert.equal(second.result.manifest.source.snapshot_id, leading.result.manifest.source.snapshot_id);
    assert.deepEqual(second.result.claims.map(({ group, delta, total_delta }) => [group, delta, total_delta]), [
      [{}, '6.00', '6.00'], [{ channel: 'web' }, '30.00', '6.00'], [{ channel: 'store' }, '-24.00', '6.00'],
    ]);
    assert.equal(second.budget_usage.queries, 4);
    assert.deepEqual(secondPlans.map(([group]) => group), [[], [], ['channel'], ['channel']]);

    const bothPlans = [];
    const both = await run({ ...request, max_branches: 2 }, owner(read, bothPlans));
    assert.equal(both.status, 'completed');
    assert.equal(both.result.manifest.source.snapshot_id, leading.result.manifest.source.snapshot_id);
    assert.equal(both.budget_usage.queries, 8);
    assert.deepEqual(both.result.claims.map(({ group, delta, total_delta }) => [group, delta, total_delta]), [
      [{}, '18.00', '18.00'],
      [{ region: 'North' }, '12.00', '18.00'],
      [{ region: 'South' }, '6.00', '18.00'],
      [{ region: 'North', channel: 'web' }, '12.00', '12.00'],
      [{ region: 'South', channel: 'web' }, '30.00', '6.00'],
      [{ region: 'South', channel: 'store' }, '-24.00', '6.00'],
    ]);
    assert.deepEqual(bothPlans, [
      ...originalPlans, ...Array.from({ length: 2 }, () => [
        ['channel'], [{ dimension: 'region', op: 'eq', value: 'South' }],
      ]),
    ]);
    const [, north, south, northChild, ...southChildren] = both.result.claims;
    assert.equal(northChild.parent_claim_id, north.claim_id);
    assert.ok(southChildren.every(child => child.parent_claim_id === south.claim_id));
    assert.deepEqual(northChild.evidence_ids, [...north.evidence_ids, ...both.result.evidence.slice(4, 6).map(e => e.evidence_id)]);
    assert.deepEqual(southChildren[0].evidence_ids, [...south.evidence_ids, ...both.result.evidence.slice(6, 8).map(e => e.evidence_id)]);
    assert.deepEqual(southChildren[1].evidence_ids, southChildren[0].evidence_ids);
  }, direct, withDirect, sql);
});

test('two root paths retain their order through deeper ratio and additive reconciliations', async () => {
  await withSales(async read => {
    const west = { dimension: 'region', op: 'eq', value: 'West' };
    const store = { dimension: 'channel', op: 'eq', value: 'store' };
    const expectedPlans = [
      ...traces.slice(0, 6), [['channel'], [west]], [['channel'], [west]],
      ...traces.slice(6), [['product'], [west, store]], [['product'], [west, store]],
    ];
    const expectedGroups = [
      {}, { region: null }, { region: 'West' },
      { region: null, channel: '' }, { region: null, channel: 'web' }, { region: 'West', channel: 'store' },
      { region: null, channel: '', product: 'Rose' }, { region: null, channel: '', product: 'Old' },
      { region: 'West', channel: 'store', product: 'West SKU' },
    ];
    for (const [metric, expectedDeltas] of [
      ['revenue', ['7.35', '9.45', '-3.15', '6.30', '3.15', '-3.15', '7.35', '-1.05', '-3.15']],
      ['unit_price', ['-0.38684211', '-0.30947369', '-0.11605263', '-0.42552632', '0.11605263',
        '-0.11605263', '-0.38684211', '-0.03868421', '-0.11605263']],
    ]) {
      const plans = [];
      const session = await run({ ...goal, metric, max_branches: 2, budget: { top_k: 2 } }, owner(read, plans));
      assert.equal(session.status, 'completed');
      assert.deepEqual(plans, expectedPlans);
      assert.equal(session.budget_usage.depth, 3);
      assert.equal(session.budget_usage.queries, 12);
      assert.deepEqual(session.result.claims.map(({ group }) => group), expectedGroups);
      assert.deepEqual(session.result.claims.map(({ delta }) => delta), expectedDeltas);
      const [total, first, second, ...children] = session.result.claims;
      const [rootRemainder] = session.result.remainders;
      assert.equal(session.result.remainders.length, 1);
      assert.equal(units(first.delta) + units(second.delta) + units(rootRemainder.delta), units(total.delta));
      for (const parent of [first, second, children[0], children[2]]) {
        const members = children.filter(child => child.parent_claim_id === parent.claim_id);
        assert.equal(members.reduce((sum, child) => sum + units(child.delta), 0n), units(parent.delta));
        assert.ok(members.every(child => child.total_delta === parent.delta &&
          child.evidence_ids.slice(0, -2).every((id, index) => id === parent.evidence_ids[index])));
      }
    }
  });
});

test('two-branch budgets stop the entire breadth-first schedule at its first limit', async () => {
  await withSales(async read => {
    for (const [budget, queries, depth, warning] of [
      [{ max_queries: 7 }, 6, 2, 'QUERY_BUDGET_LIMIT'],
      [{ max_queries: 9 }, 8, 2, 'QUERY_BUDGET_LIMIT'],
      [{ max_queries: 11 }, 10, 3, 'QUERY_BUDGET_LIMIT'],
      [{ max_depth: 2 }, 8, 2, 'DEPTH_LIMIT'],
    ]) {
      const plans = [];
      const session = await run({ ...goal, max_branches: 2, budget: { top_k: 2, ...budget } }, owner(read, plans));
      assert.equal(session.status, 'partial');
      assert.equal(session.budget_usage.queries, queries);
      assert.equal(session.budget_usage.depth, depth);
      assert.equal(plans.length, queries);
      assert.equal(session.result.evidence.length, queries);
      assert.ok(session.result.warnings.includes(warning));
      const roots = session.result.claims.filter(cell => Object.keys(cell.group).length === 1);
      const completed = session.result.claims.filter(cell => cell.parent_claim_id === roots[1].claim_id);
      assert.equal(completed.length, queries >= 8 ? 1 : 0);
      assert.ok(completed.every(cell => cell.group.region === 'West'));
    }

    const plans = [];
    const session = await run({ ...goal, max_branches: 2 }, owner(read, plans));
    assert.equal(session.status, 'completed');
    assert.deepEqual(plans, traces);
    assert.equal(session.budget_usage.queries, 8);

    const allRootsPlans = [];
    const allRoots = await run({ ...goal, max_branches: 2, budget: { top_k: 10 } }, owner(read, allRootsPlans));
    assert.equal(allRoots.status, 'completed');
    assert.deepEqual(allRoots.result.claims.filter(cell => Object.keys(cell.group).length === 1)
      .map(cell => cell.group.region), [null, 'West', 'East']);
    assert.ok(allRootsPlans.every(([, filters]) => filters.every(filter => filter.value !== 'East')));
    assert.equal(allRoots.budget_usage.queries, 12);
  });
});

test('reconcile a separate truncated channel breakdown for each selected root', async () => {
  const sql = seed + `
    DELETE FROM sales;
    INSERT INTO sales VALUES
      ('cedar', 1, '2026-01-01', 'A', 'web', 'a', '', 100, 1, true),
      ('cedar', 2, '2026-01-04', 'A', 'web', 'a', '', 112, 1, true),
      ('cedar', 3, '2026-01-01', 'A', 'app', 'b', '', 100, 1, true),
      ('cedar', 4, '2026-01-04', 'A', 'app', 'b', '', 98, 1, true),
      ('cedar', 5, '2026-01-01', 'A', 'store', 'c', '', 100, 1, true),
      ('cedar', 6, '2026-01-04', 'A', 'store', 'c', '', 109, 1, true),
      ('cedar', 7, '2026-01-01', 'B', 'web', 'd', '', 100, 1, true),
      ('cedar', 8, '2026-01-04', 'B', 'web', 'd', '', 115, 1, true),
      ('cedar', 9, '2026-01-01', 'B', 'app', 'e', '', 100, 1, true),
      ('cedar', 10,'2026-01-04', 'B', 'app', 'e', '', 92, 1, true),
      ('cedar', 11,'2026-01-01', 'B', 'store', 'f', '', 100, 1, true),
      ('cedar', 12,'2026-01-04', 'B', 'store', 'f', '', 107, 1, true);
  `;
  await withSales(async read => {
    const request = { ...goal, allowed_dimensions: ['region', 'channel'], max_branches: 2, budget: { top_k: 2 } };
    const session = await run(request, owner(read, []));
    assert.equal(session.status, 'completed');
    const { claims, remainders, warnings } = session.result;
    assert.ok(warnings.includes('TOP_K_TRUNCATED'));
    assert.deepEqual(remainders.map(({ dimension, omitted_groups, delta }) => [dimension, omitted_groups, delta]),
      [['channel', 1, '-2.00'], ['channel', 1, '7.00']]);
    assert.deepEqual(remainders.map(cell => cell.parent_claim_id), [claims[1].claim_id, claims[2].claim_id]);
    for (const [root, remainder] of [[claims[1], remainders[0]], [claims[2], remainders[1]]]) {
      const children = claims.filter(cell => cell.parent_claim_id === root.claim_id);
      assert.deepEqual(children[0].evidence_ids, remainder.evidence_ids);
      assert.equal(children.reduce((sum, cell) => sum + units(cell.delta), units(remainder.delta)), units(root.delta));
    }
    assert.equal(session.budget_usage.queries, 8);
  }, direct, withDirect, sql);
});

test('a NULL metric in the second branch retains prior reconciliations and only the completed pair evidence', async () => {
  const nullableModel = registerDataset({ ...salesDefinition, columns: {
    ...salesDefinition.columns, amount: { ...salesDefinition.columns.amount, nullable: true },
  } });
  const sql = seed + `
    DELETE FROM sales;
    INSERT INTO sales VALUES
      ('cedar', 1, '2026-01-01', 'North', 'web', 'a', '', 100, 1, true),
      ('cedar', 2, '2026-01-04', 'North', 'web', 'a', '', 112, 1, true),
      ('cedar', 3, '2026-01-01', 'South', 'web', 'b', '', 60, 1, true),
      ('cedar', 4, '2026-01-04', 'South', 'web', 'b', '', 106, 1, true),
      ('cedar', 5, '2026-01-01', 'South', 'store', 'c', '', 40, 1, true),
      ('cedar', 6, '2026-01-04', 'South', 'store', 'c', '', NULL, 1, true);
  `;
  await withSales(async read => {
    const plans = [];
    const request = { ...goal, max_branches: 2, budget: { top_k: 2 } };
    const session = await (await startAnalysis(nullableModel, request,
      owner(read, plans, () => ({ dataset: nullableModel })))).result;
    assert.equal(session.status, 'partial');
    assert.ok(session.result.warnings.includes('MISSING_DIMENSION_VALUES'));
    assert.deepEqual(session.result.claims.map(({ group, delta }) => [group, delta]), [
      [{}, '18.00'], [{ region: 'North' }, '12.00'], [{ region: 'South' }, '6.00'],
      [{ region: 'North', channel: 'web' }, '12.00'],
    ]);
    assert.equal(session.result.evidence.length, 8);
    assert.equal(session.budget_usage.queries, 8);
    assert.ok(plans.every(([group]) => !group.includes('product')));
    assert.deepEqual(session.result.claims.at(-1).evidence_ids, session.result.evidence.slice(0, 6).map(item => item.evidence_id));
  }, direct, withDirect, sql);
});

test('refuse the entire diagnosis if the second root path is denied', async () => {
  await withSales(async read => {
    const plans = [];
    const rejected = owner(read, plans, plan => plan.filters?.some(filter => filter.value === 'West')
      ? { dimensions: ['channel', 'product'] } : {});
    const session = await run({ ...goal, max_branches: 2, budget: { top_k: 2 } }, rejected);
    assert.equal(session.status, 'failed');
    assert.equal(session.error, 'ACCESS_DENIED');
    assert.equal(session.result, undefined);
    assert.deepEqual(plans, traces.slice(0, 6));
  });
});

test('the default diagnosis keeps independent dimensions and no parent filters', async () => {
  await withSales(async read => {
    const { drill_down, ...independent } = goal;
    const plans = [];
    const { result } = await run(independent, owner(read, plans));
    assert.equal(result.outcome, 'verified');
    assert.ok(result.warnings.includes('INDEPENDENT_DIMENSION_BREAKDOWNS'));
    assert.deepEqual(result.claims.map(claim => claim.group), [{}, { region: null }, { channel: '' }, { product: 'Rose' }]);
    assert.ok(result.claims.every(claim => !Object.hasOwn(claim, 'parent_claim_id')));
    assert.ok(plans.every(([group, filters]) => group.length <= 1 && filters.length === 0));
  });
});

test('depth and query caps keep only fully reconciled parent levels', async () => {
  await withSales(async read => {
    for (const [budget, warning] of [[{ max_depth: 1 }, 'DEPTH_LIMIT'], [{ max_queries: 5 }, 'QUERY_BUDGET_LIMIT']]) {
      const plans = [];
      const session = await run({ ...goal, budget: { ...goal.budget, ...budget } }, owner(read, plans));
      assert.equal(session.status, 'partial');
      assert.equal(session.result.outcome, 'partial');
      assert.ok(session.result.warnings.includes(warning));
      assert.deepEqual(plans, traces.slice(0, 4));
      assert.equal(session.budget_usage.depth, 1);
      assert.equal(session.budget_usage.queries, 4);
      assert.deepEqual(session.result.claims.map(claim => claim.group), groups.slice(0, 2));
      assert.deepEqual(session.result.remainders.map(claim => claim.dimension), ['region']);
    }
  });
});

test('a denied parent filter or stale grant stops before reading a deeper branch', async () => {
  await withSales(async read => {
    for (const [amendment, code] of [
      [{ dimensions: ['channel', 'product'] }, 'ACCESS_DENIED'],
      [{ snapshot: { ...snapshot, id: 'different-snapshot' } }, 'INVALID_SOURCE'],
      [{ constraints: [{ column: 'paid', op: 'eq', value: 'false' }] }, 'ACCESS_DENIED'],
    ]) {
      const plans = [];
      const changed = owner(read, plans, plan => plan.filters?.length ? amendment : {});
      const session = await run(goal, changed);
      assert.equal(session.status, 'failed');
      assert.equal(session.error, code);
      assert.equal(session.result, undefined);
      assert.deepEqual(plans, traces.slice(0, 4));
    }

    const plans = [];
    await assert.rejects(startAnalysis(model, { ...goal, allowed_dimensions: ['region', 'secret'] }, owner(read, plans)),
      { code: 'ACCESS_DENIED' });
    assert.deepEqual(plans, []);
  });
});

test('stop descending when no contribution is nonzero', async () => {
  const identical = seed + `
    DELETE FROM sales WHERE sold_on >= DATE '2026-01-04';
    INSERT INTO sales SELECT workspace_id, id + 1000, sold_on + 3, region, channel, product, secret, amount, units, paid
      FROM sales WHERE sold_on < DATE '2026-01-04';
  `;
  await withSales(async read => {
    for (const options of [{}, { max_branches: 2 }]) {
      const plans = [];
      const session = await run({ ...goal, ...options }, owner(read, plans));
      assert.equal(session.status, 'completed');
      assert.ok(session.result.claims.every(claim => claim.delta === '0.00'));
      assert.ok(session.result.warnings.includes('NO_DISPLAYED_CONTRIBUTION'));
      assert.ok(plans.every(([group]) => group.length === 0 || group[0] === 'region'));
      assert.equal(session.budget_usage.queries, plans.length);
      assert.ok(plans.length <= 4);
    }
  }, direct, withDirect, identical);
});

test('reject corrupt drill-down paths, reconciliations, evidence and declared depth', async () => {
  await withSales(async read => {
    const { session_id, status, request, result, budget_usage } = await run(goal, owner(read, []));
    assert.equal(status, 'completed');
    const mutations = [
      ['unexplained early stop', input => {
        input.result.claims.pop();
        input.result.remainders.pop();
        input.result.evidence.splice(-2);
        input.budget_usage.depth--;
        input.budget_usage.queries -= 2;
      }],
      ['unjustified stop', input => { input.result.warnings.push('NO_DISPLAYED_CONTRIBUTION'); }],
      ['omitted leader', input => {
        const leader = input.result.claims.at(-1);
        const rest = input.result.remainders.at(-1);
        for (const key of ['delta', 'contribution_share']) [leader[key], rest[key]] = [rest[key], leader[key]];
      }],
      ['root group parent', input => { input.result.claims[1].parent_claim_id = input.result.claims[0].claim_id; }],
      ['skipped parent', input => { input.result.claims[3].parent_claim_id = input.result.claims[1].claim_id; }],
      ['changed ancestor', input => { input.result.claims[3].group.region = 'West'; }],
      ['wrong displayed parent', input => { input.result.claims[3].total_delta = '5.25'; }],
      ['wrong remainder parent', input => { input.result.remainders[2].parent_claim_id = input.result.claims[1].claim_id; }],
      ['swapped evidence windows', input => {
        for (const cell of [input.result.claims[3], input.result.remainders[2]]) {
          const ids = cell.evidence_ids;
          [ids[ids.length - 2], ids[ids.length - 1]] = [ids[ids.length - 1], ids[ids.length - 2]];
        }
      }],
      ['understated depth', input => { input.budget_usage.depth = 2; }],
      ['missing operator', input => {
        input.result.manifest.operators = input.result.manifest.operators.filter(item => item.operator !== 'ranked_drill_down');
      }],
    ];
    for (const [label, mutate] of mutations) {
      const input = structuredClone({ session_id, status, result, budget_usage });
      mutate(input);
      assert.throws(() => validateAnalysisSession(input, request), { code: 'INVALID_RESULT' }, label);
    }
  });
});

test('reject an out-of-order ranking even when the complete contribution sum is unchanged', async () => {
  await withSales(async read => {
    const { session_id, status, request, result, budget_usage } = await run({ ...goal, budget: { top_k: 10 } }, owner(read, []));
    const changed = structuredClone(result);
    const cells = changed.claims;
    [cells[cells.length - 2], cells[cells.length - 1]] = [cells.at(-1), cells.at(-2)];
    assert.throws(() => validateAnalysisSession({ session_id, status, result: changed, budget_usage }, request),
      { code: 'INVALID_RESULT' });
  });
});

test('offsetting root changes still drill into a nonzero parent with a meaningful local share', async () => {
  const offset = seed + `
    INSERT INTO sales SELECT 'cedar', n + 1000, DATE '2026-01-01',
        CASE WHEN n < 3 THEN 'West' ELSE 'East' END, 'store', 'Offset', 'not permitted', 1.05, 1, true
    FROM range(7) t(n);
  `;
  await withSales(async read => {
    const plans = [];
    const session = await run(goal, owner(read, plans));
    assert.equal(session.status, 'completed');
    const { claims, remainders, warnings } = session.result;
    assert.ok(warnings.includes('ZERO_TOTAL_CHANGE'));
    assert.deepEqual(plans, traces);
    assert.deepEqual(claims.map(claim => [claim.delta, claim.total_delta, claim.contribution_share]), [
      ['0.00', '0.00', null], ['9.45', '0.00', null], ['6.30', '9.45', 2 / 3], ['7.35', '6.30', 7 / 6],
    ]);
    assert.deepEqual([remainders[0].delta, remainders[0].contribution_share], ['-9.45', null]);
  }, direct, withDirect, offset);
});

test('adaptive dimension order chooses the stronger channel over the supplied region order', async () => {
  const sql = seed + `
    DELETE FROM sales;
    INSERT INTO sales VALUES
      ('cedar', 1, '2026-01-01', 'North', 'web',   'n1', '', 100.00, 1, true),
      ('cedar', 2, '2026-01-04', 'North', 'web',   'n1', '', 160.00, 1, true),
      ('cedar', 3, '2026-01-01', 'North', 'store', 'n2', '',  50.00, 1, true),
      ('cedar', 4, '2026-01-04', 'North', 'store', 'n2', '',  40.00, 1, true),
      ('cedar', 5, '2026-01-01', 'South', 'web',   's1', '',  10.00, 1, true),
      ('cedar', 6, '2026-01-04', 'South', 'web',   's1', '',  50.00, 1, true),
      ('cedar', 7, '2026-01-01', 'South', 'store', 's2', '',  60.00, 1, true),
      ('cedar', 8, '2026-01-04', 'South', 'store', 's2', '',  10.00, 1, true);
  `;
  await withSales(async read => {
    const request = { ...goal, metric: 'revenue', allowed_dimensions: ['region', 'channel'],
      dimension_order: 'adaptive', budget: { top_k: 10 } };
    const plans = [];
    const session = await run(request, owner(read, plans));
    assert.equal(session.status, 'completed', session.error);
    const { claims, warnings, evidence, outcome } = session.result;
    assert.equal(outcome, 'verified');
    assert.ok(warnings.includes('ADAPTIVE_SELECTION'));
    assert.ok(!warnings.includes('TOP_K_TRUNCATED'));
    assert.deepEqual(claims.map(({ group, delta }) => [group, delta]), [
      [{}, '40.00'],
      [{ channel: 'web' }, '100.00'],
      [{ channel: 'store' }, '-60.00'],
      [{ channel: 'web', region: 'North' }, '60.00'],
      [{ channel: 'web', region: 'South' }, '40.00'],
    ]);
    assert.deepEqual(claims[1].dimension_selection, {
      order: 'adaptive',
      candidates: [
        { dimension: 'region', leading_contribution: '50.00' },
        { dimension: 'channel', leading_contribution: '100.00' },
      ],
    });
    assert.equal(claims[3].parent_claim_id, claims[1].claim_id);
    assert.equal(claims[4].parent_claim_id, claims[1].claim_id);
    assert.equal(claims[1].parent_claim_id, undefined);
    assert.equal(units(claims[1].delta) + units(claims[2].delta), units(claims[0].delta));
    assert.equal(units(claims[3].delta) + units(claims[4].delta), units(claims[1].delta));
    assert.deepEqual(claims[3].dimension_selection, {
      order: 'adaptive', candidates: [{ dimension: 'region', leading_contribution: '60.00' }],
    });
    assert.deepEqual(evidence.map(entry => [entry.dimension, entry.candidate === true]), [
      [null, false], [null, false],
      ['region', true], ['region', true],
      ['channel', false], ['channel', false],
      ['region', false], ['region', false],
    ]);
    assert.equal(session.budget_usage.queries, 8);
    assert.equal(session.budget_usage.depth, 2);
    assert.deepEqual(plans, [
      [[], []], [[], []],
      [['region'], []], [['region'], []],
      [['channel'], []], [['channel'], []],
      [['region'], [{ dimension: 'channel', op: 'eq', value: 'web' }]],
      [['region'], [{ dimension: 'channel', op: 'eq', value: 'web' }]],
    ]);

    const suppliedPlans = [];
    const supplied = await run({ ...request, dimension_order: 'supplied' }, owner(read, suppliedPlans));
    assert.equal(supplied.status, 'completed', supplied.error);
    assert.deepEqual(supplied.result.claims[1].group, { region: 'North' });
    assert.ok(!supplied.result.warnings.includes('ADAPTIVE_SELECTION'));
    assert.ok(supplied.result.claims.every(claim => !Object.hasOwn(claim, 'dimension_selection')));
    assert.equal(supplied.budget_usage.queries, 6);
    assert.notEqual(supplied.result.manifest.plan_fingerprint, session.result.manifest.plan_fingerprint);
    assert.notEqual(supplied.result.manifest.result_fingerprint, session.result.manifest.result_fingerprint);
  }, direct, withDirect, sql);
});
