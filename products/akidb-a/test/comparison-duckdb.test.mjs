// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { compareGroups, registerDataset, startAnalysis } from 'akidb-a';
import { validateAnalysisSession } from '../src/analysis-contracts.mjs';
import { claimGraph, resultFingerprint } from '../src/analysis-fingerprint.mjs';
import { welchInference } from '../src/statistics.mjs';
import { loadEngine, withDirect, withFixture, withOwner } from './support/duckdb.mjs';

const required = type => ({ type, nullable: false });
const model = registerDataset({
  dataset: 'sales', version: 1, grain: ['workspace_id', 'id'], time_field: 'sold_on',
  columns: {
    workspace_id: required('VARCHAR'), id: required('BIGINT'), sold_on: required('DATE'), active: required('BOOLEAN'),
    cohort: required('VARCHAR'), subject_key: { type: 'VARCHAR', nullable: true },
    amount: { type: 'DECIMAL(24,2)', nullable: true }, private_segment: required('VARCHAR'),
  },
  dimensions: {
    cohort: { column: 'cohort', version: 1 }, subject: { column: 'subject_key', version: 1 },
    private_segment: { column: 'private_segment', version: 1 },
  },
  metrics: {
    orders: { aggregation: 'count', version: 1, unit: 'orders' },
    revenue: { aggregation: 'sum', column: 'amount', version: 2, unit: 'USD' },
  },
});

const seed = `
CREATE TABLE sales AS
SELECT workspace_id COLLATE NOCASE AS workspace_id, row_number() OVER () AS id, sold_on::DATE AS sold_on,
       active, cohort, subject_key, amount::DECIMAL(24,2) AS amount, 'hidden segment' AS private_segment
FROM (VALUES
  ('cedar', '2026-11-01', true,  'A', 'private-key-a1',  1.25, 1),
  ('cedar', '2026-11-02', true,  'A', 'private-key-a2',  0.75, 2),
  ('cedar', '2026-11-02', true,  'A', 'private-key-a3',  1.25, 4),
  ('cedar', '2026-11-03', true,  'B', 'private-key-b1',  2.50, 3),
  ('cedar', '2026-11-03', true,  'B', 'private-key-b2',  0.50, 5),
  ('cedar', '2026-11-04', true,  'B', 'private-key-b3',  1.25, 7),
  ('cedar', '2026-11-04', true,  'C', 'private-key-c1', -0.50, 2),
  ('cedar', '2026-11-05', true,  'C', 'private-key-c2',  4.25, 1),
  ('cedar', '2026-11-05', true,  'C', 'private-key-c3',  0.50, 3),
  ('cedar', '2026-11-30', true,  'C', 'private-key-c4',  1.75, 2),
  ('cedar', '2026-11-05', true,  'D', 'private-key-d1',  1.00, 1),
  ('cedar', '2026-11-05', true,  'D', 'private-key-d2',  1.50, 2),
  ('cedar', '2026-11-05', true,  'D', 'private-key-d3',  2.25, 3),
  ('cedar', '2026-11-05', true,  'E', 'private-key-e1',  1.00, 2),
  ('cedar', '2026-11-05', true,  'E', 'private-key-e2',  1.50, 3),
  ('cedar', '2026-11-05', true,  'E', 'private-key-e3',  2.25, 4),
  ('cedar', '2026-11-05', true,  'nonfamily-only', 'private-key-a1', 90.00, 10),
  ('cedar', '2026-12-01', true,  'A', 'private-key-b1', 90.00, 10),
  ('cedar', '2026-11-05', false, 'A', 'private-key-b2', 90.00, 10),
  ('CEDAR', '2026-11-05', true,  'A', 'private-key-b3', 90.00, 10)
) source(workspace_id, sold_on, active, cohort, subject_key, amount, n), LATERAL range(n);
`;

const period = { start: '2026-11-01', end_exclusive: '2026-12-01' };
const goal = {
  goal: 'compare_groups', dataset: model.dataset, metric: 'orders', group_dimension: 'cohort', unit_dimension: 'subject',
  groups: ['B', 'A', 'C'], period,
};
const snapshot = {
  id: 'comparison-sales', observed_at: '2026-12-01T00:00:01Z', complete: true, coverage: period,
};
const permit = {
  dataset: model, workspace_id: 'cedar', metrics: Object.keys(model.metrics), dimensions: ['cohort', 'subject'],
  snapshot, constraints: [{ column: 'active', op: 'eq', value: 'true' }],
  budget: { max_rows: 100, max_bytes: 65_536, timeout_ms: 5000 },
};
const direct = loadEngine();
const routes = [['DuckDB', direct, withDirect]];
if (process.env.AX_BI_ROOT) routes.push(['AX BI chart-v1', loadEngine(true), withOwner]);
const withSales = (run, engine = direct, connect = withDirect, sql = seed) =>
  withFixture(engine, sql, file => connect(engine, file, run));

function host(read, request = goal, { reads = [], grant, design } = {}) {
  const comparison_design = {
    design: 'independent', version: 1, metric: request.metric, group_dimension: goal.group_dimension,
    unit_dimension: goal.unit_dimension, groups: [...goal.groups], minimum_units: 3, ...design,
  };
  let authorizations = 0;
  return { comparison_design, authorize(plan) {
    authorizations++;
    return {
      ...permit, ...grant?.(plan, authorizations),
      read(sql, bindings, signal) {
        reads.push({ plan, sql });
        return read(sql, bindings, signal);
      },
    };
  } };
}

const run = async (request, owner) => (await startAnalysis(model, request, owner)).result;
const samples = {
  orders: { A: [1, 2, 4], B: [3, 5, 7], C: [2, 1, 3, 2] },
  revenue: { A: [1.25, 1.5, 5], B: [7.5, 2.5, 8.75], C: [-1, 4.25, 1.5, 3.5] },
};

test('group comparison publication requires statistics computed from the authorized units', async () => {
  await withSales(async read => {
    const { request, schema_version, ...record } = await run(goal, host(read));
    assert.equal(record.status, 'completed');
    assert.deepEqual(validateAnalysisSession(structuredClone(record), request).result, record.result);
    const draft = structuredClone(record);
    Object.assign(draft.result.comparison, compareGroups({ design: 'independent', groups: goal.groups.map(name => ({
      name, values: name === 'B' ? [13, 15, 17] : samples.orders[name],
    })) }));
    draft.result.claim_graph = claimGraph(draft.result);
    draft.result.manifest.result_fingerprint = resultFingerprint(request, draft.result);
    assert.throws(() => validateAnalysisSession(draft, request), { code: 'INVALID_RESULT' });

    for (const field of ['query_id', 'manifest_ref']) {
      const relabeled = structuredClone(record);
      relabeled.result.evidence[0][field] += '-replaced';
      assert.equal(resultFingerprint(request, relabeled.result), record.result.manifest.result_fingerprint);
      assert.throws(() => validateAnalysisSession(relabeled, request), { code: 'INVALID_RESULT' });
    }
  });
});

for (const [route, engine, connect] of routes) {
  test(route + ' compares complete count and sum cohorts from one bounded owner read', async () => {
    await withSales(async read => {
      for (const metric of Object.keys(samples)) {
        const request = { ...goal, metric, budget: { max_queries: 1, max_depth: 2, top_k: 1 } };
        const reads = [];
        const handle = await startAnalysis(model, request, host(read, request, { reads }));
        const session = await handle.result;
        assert.equal(session.session_id, handle.id);
        assert.equal(handle.getStatus(), session);
        assert.equal(session.status, 'completed');
        assert.equal(session.result.outcome, 'verified');
        assert.deepEqual(session.result.claims, []);
        assert.equal(session.budget_usage.queries, 1);
        assert.equal(session.budget_usage.depth, 2);
        assert.equal(reads.length, 1);
        assert.deepEqual(reads[0].plan.group_by, [goal.group_dimension, goal.unit_dimension]);
        assert.deepEqual(reads[0].plan.metrics, [metric]);
        assert.match(reads[0].sql, /\bGROUP BY\b/i);
        assert.equal(session.result.manifest.source.snapshot_id, snapshot.id);
        assert.deepEqual(session.result.manifest.operators, [
          { operator: 'catalog_aggregate', version: 1 }, { operator: 'welch_t', version: 1 },
        ]);
        const [evidence] = session.result.evidence;
        assert.equal(session.result.evidence.length, 1);
        assert.equal(evidence.operator, 'catalog_aggregate');
        assert.equal(evidence.dimension, goal.group_dimension);
        assert.equal(evidence.window, 'assessment');
        assert.equal(evidence.manifest_ref, session.result.manifest.manifest_id);
        assert.match(evidence.query_fingerprint, /^[0-9a-f]{64}$/);
        const inference = compareGroups({ design: 'independent', confidence: 0.95, groups: goal.groups.map(name => ({
          name, values: samples[metric][name],
        })) });
        assert.deepEqual(session.result.comparison, {
          ...inference, group_dimension: goal.group_dimension, unit_dimension: goal.unit_dimension, design_version: 1,
          minimum_units: 3, causal_claim: false, evidence_ids: [evidence.evidence_id],
        });
        const { comparison, manifest } = session.result;
        for (const record of [session, session.request, session.request.groups, comparison, comparison.assumptions,
          comparison.groups, comparison.groups[0], comparison.contrasts, comparison.contrasts[0].confidence_interval,
          comparison.evidence_ids, evidence, manifest, manifest.operators]) assert.ok(Object.isFrozen(record));
        assert.doesNotMatch(JSON.stringify(session),
          /private-key-|hidden segment|nonfamily-only|subject_key|workspace_id|constraints|\bSELECT\b|"values"/);
      }
    }, engine, connect);
  });
}

test('only independent designs in the exact owner-declared group order can read samples', async () => {
  await withSales(async read => {
    const reads = [];
    const trusted = host(read, goal, { reads });
    for (const [request, owner] of [
      [goal, { authorize: trusted.authorize }],
      [{ ...goal, groups: goal.groups.toReversed() }, trusted],
      [{ ...goal, groups: goal.groups.slice(0, 2) }, trusted],
      [{ ...goal, unit_dimension: 'private_segment' }, trusted],
      [goal, host(read, goal, { reads, design: { design: 'paired' } })],
      [goal, host(read, goal, { reads, design: { metric: 'revenue' } })],
      [goal, host(read, goal, { reads, design: { minimum_units: 1 } })],
      [goal, host(read, goal, { reads, grant: () => ({ dimensions: ['cohort'] }) })],
    ]) await assert.rejects(startAnalysis(model, request, owner), { code: 'ACCESS_DENIED' });
    for (const groups of [['A'], ['A', 'A'], ['A', '']]) {
      await assert.rejects(startAnalysis(model, { ...goal, groups }, trusted), { code: 'INVALID_REQUEST' });
    }
    await assert.rejects(startAnalysis(model, { ...goal, budget: { max_depth: 1 } }, trusted), { code: 'LIMIT_EXCEEDED' });
    assert.deepEqual(reads, []);

    const groups = [...goal.groups, 'D', 'E'];
    const expanded = { ...goal, groups };
    const session = await run(expanded, host(read, expanded, { reads, design: { groups } }));
    assert.deepEqual(session.result.comparison.groups.map(group => group.name), groups);
    assert.equal(session.result.comparison.family_size, 10);
    assert.equal(reads.length, 1);

    const six = [...groups, 'nonfamily-only'];
    await assert.rejects(startAnalysis(model, { ...goal, groups: six }, host(read, goal, { reads, design: { groups: six } })),
      { code: 'LIMIT_EXCEEDED' });
    assert.equal(reads.length, 1);
  });
});

test('the request and trusted design are pinned before either authorization can mutate them', async () => {
  await withSales(async read => {
    const request = structuredClone(goal);
    const owner = host(read);
    const authorize = owner.authorize;
    let calls = 0;
    owner.authorize = async (...args) => {
      calls++;
      if (calls === 1) {
        request.groups.reverse();
        request.period.start = '2026-11-30';
        owner.comparison_design.groups.reverse();
      } else {
        owner.comparison_design.version = 2;
        owner.comparison_design.minimum_units = 99;
      }
      return authorize(...args);
    };
    const { request: resolved, result } = await run(request, owner);
    assert.equal(calls, 2);
    assert.deepEqual(resolved.groups, goal.groups);
    assert.equal(resolved.period.start, period.start);
    assert.equal(resolved.design_version, 1);
    assert.equal(resolved.minimum_units, 3);
    assert.deepEqual(result.comparison.groups.map(group => group.name), goal.groups);
  });
});

test('low samples, overlap, missing unit identity and missing per-unit sums suppress the whole family', async () => {
  const cases = [
    ["DELETE FROM sales WHERE subject_key IN ('private-key-c3', 'private-key-c4');", 'orders', 'INSUFFICIENT_SAMPLE'],
    ["UPDATE sales SET subject_key = 'private-key-a1' WHERE subject_key = 'private-key-b1';", 'orders', 'OVERLAPPING_UNITS'],
    ["UPDATE sales SET subject_key = NULL WHERE subject_key = 'private-key-b1';", 'orders', 'MISSING_UNIT_IDENTITY'],
    ["UPDATE sales SET amount = NULL WHERE subject_key = 'private-key-b1';", 'revenue', 'MISSING_OBSERVATIONS'],
  ];
  for (const [change, metric, warning] of cases) {
    await withSales(async read => {
      const request = { ...goal, metric };
      const reads = [];
      const { status, result } = await run(request, host(read, request, { reads }));
      assert.equal(status, 'completed');
      assert.equal(result.outcome, 'insufficient_data');
      assert.ok(result.warnings.includes(warning));
      assert.deepEqual(result.claims, []);
      assert.equal(result.evidence.length, 1);
      assert.equal(reads.length, 1);
      assert.equal(Object.hasOwn(result, 'comparison'), false);
      assert.doesNotMatch(JSON.stringify(result), /private-key-|nonfamily-only/);
    }, direct, withDirect, seed + change);
  }
});

test('a refused or stale read grant and missing coverage prevent SQL execution', async () => {
  await withSales(async read => {
    const reads = [];
    const cases = [
      [{ dimensions: ['cohort'] }, 'ACCESS_DENIED'],
      [{ snapshot: { ...snapshot, id: 'stale-comparison' } }, 'INVALID_SOURCE'],
      [{ constraints: [{ column: 'active', op: 'eq', value: 'false' }] }, 'ACCESS_DENIED'],
    ];
    for (const [amendment, error] of cases) {
      const { status, error: actual, result } = await run(goal, host(read, goal, {
        reads, grant: (_plan, calls) => calls === 1 ? {} : amendment,
      }));
      assert.equal(status, 'failed');
      assert.equal(actual, error);
      assert.equal(result, undefined);
    }
    const warnings = [
      [{ snapshot: { ...snapshot, coverage: undefined } }, 'COVERAGE_UNKNOWN'],
      [{ snapshot: { ...snapshot, coverage: { ...period, end_exclusive: '2026-11-30' } } }, 'OUTSIDE_COVERAGE'],
      [{ snapshot: { ...snapshot, observed_at: '2026-11-30T00:00:01Z' } }, 'SNAPSHOT_BEFORE_ASSESSMENT_END'],
      [{ constraints: [...permit.constraints, { column: 'sold_on', op: 'gte', value: '2026-11-05' }] }, 'COVERAGE_UNKNOWN'],
    ];
    for (const [amendment, warning] of warnings) {
      const { status, result } = await run(goal, host(read, goal, { reads, grant: () => amendment }));
      assert.equal(status, 'completed');
      assert.equal(result.outcome, 'insufficient_data');
      assert.ok(result.warnings.includes(warning));
      assert.deepEqual(result.evidence, []);
      assert.equal(Object.hasOwn(result, 'comparison'), false);
    }
    assert.deepEqual(reads, []);
  });
});

test('comparison terminal validation rejects changed family, evidence, and execution bounds', async () => {
  await withSales(async read => {
    const { request, schema_version, ...terminal } = await run(goal, host(read));
    assert.equal(terminal.status, 'completed');
    assert.doesNotThrow(() => validateAnalysisSession(terminal, request));
    const mutations = [
      ['causal claim', record => { record.result.comparison.causal_claim = true; }],
      ['changed design version', record => { record.result.comparison.design_version++; }],
      ['smaller authorized minimum', record => { record.result.comparison.minimum_units--; }],
      ['below minimum', record => { record.result.comparison.groups[0].n = 2; }],
      ['changed family size', record => { record.result.comparison.family_size--; }],
      ['reordered groups', record => { record.result.comparison.groups.reverse(); }],
      ['missing contrast', record => { record.result.comparison.contrasts.pop(); }],
      ['wrong contrast names', record => { record.result.comparison.contrasts[0].left = 'outside'; }],
      ['impossible degrees of freedom with internally consistent inference', record => {
        const comparison = record.result.comparison;
        const contrast = comparison.contrasts[0];
        Object.assign(contrast, welchInference(contrast.difference, contrast.standard_error, 1,
          comparison.family_size, 1 - comparison.confidence));
      }],
      ['changed confidence level', record => { record.result.comparison.confidence = 0.9; }],
      ['changed raw p-value', record => { record.result.comparison.contrasts[0].p_value = 0; }],
      ['changed adjusted p-value', record => { record.result.comparison.contrasts[0].p_adjusted = 0; }],
      ['changed adjusted decision', record => {
        const contrast = record.result.comparison.contrasts[0];
        contrast.significant = !contrast.significant;
      }],
      ['changed simultaneous interval endpoint', record => {
        record.result.comparison.contrasts[0].confidence_interval[0] -= 1;
      }],
      ['foreign evidence', record => { record.result.comparison.evidence_ids[0] = 'other-query'; }],
      ['wrong evidence window', record => { record.result.evidence[0].window = 'baseline'; }],
      ['missing comparison operator', record => {
        record.result.manifest.operators = record.result.manifest.operators.filter(item => item.operator === 'catalog_aggregate');
      }],
      ['understated depth', record => { record.budget_usage.depth = 1; }],
      ['no query accounting', record => { record.budget_usage.queries = 0; }],
    ];
    for (const [label, mutate] of mutations) {
      const changed = structuredClone(terminal);
      mutate(changed);
      assert.throws(() => validateAnalysisSession(changed, request), { code: 'INVALID_RESULT' }, label);
    }
  });
});
