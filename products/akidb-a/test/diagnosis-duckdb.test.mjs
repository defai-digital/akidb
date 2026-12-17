// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyze, createAnalyticsRuntime, registerDataset, startAnalysis } from 'akidb-a';
import { validateAnalysisRequest, validateAnalysisSession } from '../src/analysis-contracts.mjs';
import { claimGraph, resultFingerprint } from '../src/analysis-fingerprint.mjs';
import { loadEngine, withDirect, withFixture, withOwner } from './support/duckdb.mjs';

const required = type => ({ type, nullable: false });
const model = registerDataset({
  dataset: 'sales', version: 1, grain: ['workspace_id', 'sale_id'], time_field: 'sold_on',
  columns: {
    workspace_id: required('VARCHAR'), sale_id: required('BIGINT'), sold_on: required('DATE'),
    region: required('VARCHAR'), channel: required('VARCHAR'), amount: required('DECIMAL(24,2)'),
    paid: required('BOOLEAN'), units: required('BIGINT'),
  },
  dimensions: { region: { column: 'region', version: 1 }, channel: { column: 'channel', version: 1 } },
  metrics: {
    revenue: { aggregation: 'sum', column: 'amount', unit: 'USD', version: 1 },
    orders: { aggregation: 'count', unit: 'orders', version: 1 },
    unit_price: { aggregation: 'ratio_of_sums', numerator: 'amount', denominator: 'units', unit: 'USD/unit', version: 1 },
  },
});
const seed = `
CREATE TABLE sales(workspace_id VARCHAR COLLATE NOCASE, sale_id BIGINT, sold_on DATE,
  region VARCHAR, channel VARCHAR, amount DECIMAL(24,2), paid BOOLEAN, units BIGINT);
INSERT INTO sales VALUES
  ('cedar', 1, '2026-10-01', 'North', 'retail', 9007199254740993.10, true, 1),
  ('cedar', 2, '2026-11-01', 'North', 'retail', 9007199254740993.15, true, 1),
  ('cedar', 3, '2026-11-04', 'South', 'web', 4.00, true, 1),
  ('cedar', 4, '2026-11-05', 'South', 'web', 0.20, true, 1),
  ('cedar', 5, '2026-10-05', 'West', 'retail', 5.10, true, 1),
  ('cedar', 6, '2026-10-03', 'East', 'web', 1.00, true, 1),
  ('cedar', 7, '2026-11-03', 'East', 'web', 3.00, true, 1),
  ('cedar', 8, '2026-11-07', 'West', 'web', 500.00, false, 1),
  ('CEDAR', 9, '2026-11-07', 'West', 'web', 900.00, true, 1),
  ('cedar', 10,'2026-12-01', 'West', 'web', 100.00, true, 1);
`;

const goal = {
  goal: 'diagnose_change', dataset: model.dataset, metric: 'revenue', allowed_dimensions: ['region'],
  baseline_period: { start: '2026-10-01', end_exclusive: '2026-11-01' },
  period: { start: '2026-11-01', end_exclusive: '2026-12-01' },
};
const ratioGoal = { ...goal, metric: 'unit_price' };
const snapshot = {
  id: 'sales-oct-nov', observed_at: '2026-12-01T00:00:01Z', complete: true,
  coverage: { start: goal.baseline_period.start, end_exclusive: goal.period.end_exclusive },
};
const reuse = {
  principal_id: 'cedar-analyst', policy_version: 'paid', source_version: 'sales-file', data_revision: '1',
};
const policy = {
  dataset: model, workspace_id: 'cedar', metrics: Object.keys(model.metrics), dimensions: Object.keys(model.dimensions),
  profiles: Object.keys(model.dimensions), constraints: [{ column: 'paid', op: 'eq', value: 'true' }],
  budget: { timeout_ms: 5000, max_rows: 50, max_bytes: 65_536 }, snapshot, reuse,
};
const host = (read, overrides = {}, analysis_budget) => ({
  authorize: () => ({ ...policy, read, ...overrides }),
  ...(analysis_budget && { analysis_budget }),
});

const ratioHost = (read, overrides, budget) => ({ ...host(read, overrides, budget), allow_ratio_contributions: true });

const direct = loadEngine();
const routes = [['DuckDB', direct, withDirect]];
if (process.env.AX_BI_ROOT) routes.push(['AX BI chart-v1', loadEngine(true), withOwner]);
const withSales = (fn, engine = direct, connect = withDirect) =>
  withFixture(engine, seed, file => connect(engine, file, fn));
const open = async (input, owner) => {
  const handle = await startAnalysis(model, input, owner);
  return handle.result;
};
const byRegion = claims => claims.filter(claim => Object.hasOwn(claim.group, 'region'));
const values = claims => byRegion(claims).map(claim => [claim.group.region, claim.delta, claim.total_delta]);

test('diagnosis publication requires amounts from the authorized totals and groups', async () => {
  await withSales(async read => {
    const { request, schema_version, ...record } = await open(goal, host(read));
    assert.equal(record.status, 'completed');
    assert.deepEqual(validateAnalysisSession(structuredClone(record), request).result, record.result);
    const draft = structuredClone(record);
    for (const claim of draft.result.claims) {
      claim.delta = (2 * Number(claim.delta)).toFixed(2);
      claim.total_delta = (2 * Number(claim.total_delta)).toFixed(2);
    }
    draft.result.claim_graph = claimGraph(draft.result);
    draft.result.manifest.result_fingerprint = resultFingerprint(request, draft.result);
    assert.throws(() => validateAnalysisSession(draft, request), { code: 'INVALID_RESULT' });

    const independentlyResolved = validateAnalysisRequest(goal, policy);
    assert.deepEqual(independentlyResolved, request);
    assert.throws(() => validateAnalysisSession(record, independentlyResolved), { code: 'INVALID_RESULT' });

    const counterfeitReplay = structuredClone(record);
    delete counterfeitReplay.result.manifest.replay_unavailable;
    counterfeitReplay.result.manifest.replay_of = 'other-session';
    assert.equal(resultFingerprint(request, counterfeitReplay.result), record.result.manifest.result_fingerprint);
    assert.throws(() => validateAnalysisSession(counterfeitReplay, request), { code: 'INVALID_RESULT' });

    const legacy = structuredClone(record);
    legacy.result.manifest.planner_version = 8;
    delete legacy.result.manifest.source.coverage;
    delete legacy.result.manifest.semantics;
    delete legacy.result.manifest.result_fingerprint;
    delete legacy.result.claim_graph;
    assert.deepEqual(validateAnalysisSession(legacy, independentlyResolved).result, legacy.result);
    assert.throws(() => validateAnalysisSession(legacy, request), { code: 'INVALID_RESULT' });
  });
});

for (const [name, engine, connect] of routes) {
  test(name + ' publishes exact sales changes and evidence from one authorized snapshot', async () => {
    await withSales(async read => {
      let reads = 0;
      const owner = host((...args) => { reads++; return read(...args); });
      const handle = await startAnalysis(model, goal, owner);
      const session = await handle.result;
      assert.equal(session.session_id, handle.id);
      assert.equal(handle.getStatus().status, 'completed');
      assert.equal(session.status, 'completed');
      assert.equal(session.result.outcome, 'verified');
      assert.deepEqual(values(session.result.claims), [
        ['West', '-5.10', '1.15'], ['South', '4.20', '1.15'], ['East', '2.00', '1.15'], ['North', '0.05', '1.15'],
      ]);
      assert.equal(session.result.manifest.source.snapshot_id, snapshot.id);
      assert.deepEqual(session.result.manifest.metric, { metric: goal.metric, version: 1 });
      assert.match(session.result.manifest.plan_fingerprint, /^[0-9a-f]{64}$/);
      assert.ok(reads > 0 && session.budget_usage.queries > 0);
      const evidence = new Map(session.result.evidence.map(item => [item.evidence_id, item]));
      for (const claim of byRegion(session.result.claims)) {
        assert.equal(claim.verification, 'reconciled');
        assert.equal(claim.causal_claim, false);
        assert.ok(claim.evidence_ids.length > 0);
        for (const id of claim.evidence_ids) {
          assert.equal(evidence.get(id)?.kind, 'metric');
          assert.equal(evidence.get(id)?.manifest_ref, session.result.manifest.manifest_id);
          assert.match(evidence.get(id)?.query_fingerprint, /^[0-9a-f]{64}$/);
        }
      }
      assert.ok(Object.isFrozen(session.result.claims));
      assert.doesNotMatch(JSON.stringify(session), /\bSELECT\b|workspace_id|constraints|cedar-analyst|\bpaid\b/);
    }, engine, connect);
  });
}

test('report top contributions without losing the reconciled total', async () => {
  await withSales(async read => {
    const session = await open({ ...goal, budget: { top_k: 2 } }, host(read));
    assert.deepEqual(values(session.result.claims), [['West', '-5.10', '1.15'], ['South', '4.20', '1.15']]);
    const total = session.result.claims.find(claim => !Object.keys(claim.group).length);
    assert.deepEqual([total?.delta, total?.total_delta], ['1.15', '1.15']);
    assert.ok(session.result.warnings.includes('TOP_K_TRUNCATED'));
    const [other] = session.result.remainders;
    assert.deepEqual([other.dimension, other.omitted_groups, other.delta, other.total_delta],
      ['region', 2, '2.05', '1.15']);
    assert.equal(other.contribution_share, 205 / 115);
    assert.deepEqual(other.evidence_ids, byRegion(session.result.claims)[0].evidence_ids);
    assert.ok(Object.isFrozen(other));
    assert.equal(session.budget_usage.queries, 4);
    assert.doesNotMatch(JSON.stringify(other), /East|North/);
    const { request, result, budget_usage, session_id, status } = session;
    for (const change of [
      record => { record.remainders[0].delta = '2.04'; },
      record => { record.remainders[0].omitted_groups = 0; },
      record => { record.remainders[0].evidence_ids.reverse(); },
      record => { record.claims[1].delta = '-5.100'; },
      record => { record.claims[2].group = record.claims[1].group; },
      record => { delete record.remainders; },
    ]) {
      const copy = structuredClone(result);
      change(copy);
      assert.throws(() => validateAnalysisSession({ session_id, status, budget_usage, result: copy }, request),
        { code: 'INVALID_RESULT' });
    }
  });
});

test('each cut has its own evidence and even a zero remainder is explicit', async () => {
  await withSales(async read => {
    const input = { ...goal, allowed_dimensions: ['region', 'channel'], budget: { top_k: 1 } };
    const { result } = await open(input, host(read));
    assert.deepEqual(result.remainders.map(item => [item.dimension, item.omitted_groups, item.delta]),
      [['region', 3, '6.25'], ['channel', 1, '-5.05']]);
    assert.notDeepEqual(result.remainders[0].evidence_ids, result.remainders[1].evidence_ids);
    const counts = await open({ ...goal, metric: 'orders', budget: { top_k: 2 } }, host(read));
    const [rest] = counts.result.remainders;
    assert.deepEqual([rest.delta, rest.omitted_groups, rest.contribution_share], ['0', 2, 0]);
    assert.equal((await open(goal, host(read))).result.remainders, undefined);
  });
});

test('each allowed dimension reconciles independently without a Cartesian grouping', async () => {
  await withSales(async read => {
    const session = await open({ ...goal, allowed_dimensions: ['region', 'channel'] }, host(read));
    const { claims } = session.result;
    assert.ok(claims.every(claim => Object.keys(claim.group).length <= 1 && claim.total_delta === '1.15'));
    assert.deepEqual(claims.filter(claim => Object.hasOwn(claim.group, 'channel')).map(claim =>
      [claim.group.channel, claim.delta]), [['web', '6.20'], ['retail', '-5.05']]);
    assert.equal(byRegion(claims).length, 4);
  });
});

test('order counts include new and exited groups with integer-only changes', async () => {
  await withSales(async read => {
    const session = await open({ ...goal, metric: 'orders' }, host(read));
    const changes = values(session.result.claims).filter(([, delta]) => delta !== '0');
    assert.deepEqual(changes, [['South', '2', '1'], ['West', '-1', '1']]);
    assert.ok(byRegion(session.result.claims).every(claim => claim.unit === 'orders'));
  });
});

test('missing baseline and a denied initial permit fail before any SQL', async () => {
  let reads = 0;
  const read = async () => { reads++; return []; };
  const { baseline_period, ...withoutBaseline } = goal;
  await assert.rejects(startAnalysis(model, withoutBaseline, host(read)), { code: 'INVALID_REQUEST' });
  await assert.rejects(startAnalysis(model, goal, { authorize: () => null }), { code: 'ACCESS_DENIED' });
  await assert.rejects(startAnalysis(model, goal, host(read, { dimensions: ['channel'] })), { code: 'ACCESS_DENIED' });
  assert.equal(reads, 0);
});

test('capture goal and host limits before the first asynchronous authorization', async () => {
  await withSales(async read => {
    const input = structuredClone({ ...goal, budget: { top_k: 1 } });
    const limits = { max_queries: 4 };
    const pending = startAnalysis(model, input, host(read, {}, limits));
    input.metric = 'orders';
    input.allowed_dimensions[0] = 'channel';
    input.period.end_exclusive = '2026-11-02';
    input.budget.top_k = 3;
    limits.max_queries = 1;
    const session = await (await pending).result;
    assert.equal(session.status, 'completed');
    assert.equal(session.request.metric, 'revenue');
    assert.equal(session.request.budget.max_queries, 4);
    assert.deepEqual(values(session.result.claims), [['West', '-5.10', '1.15']]);
    assert.equal(session.result.remainders[0].delta, '6.25');
  });
});

test('a snapshot observed before the assessment closed cannot support a full change diagnosis', async () => {
  const stale = { ...snapshot, observed_at: '2026-11-30T23:59:59.999Z' };
  const session = await open(goal, host(() => assert.fail('read a stale snapshot'), { snapshot: stale }));
  assert.equal(session.result.outcome, 'insufficient_data');
  assert.deepEqual(session.result.warnings, ['SNAPSHOT_BEFORE_ASSESSMENT_END']);
  assert.equal(session.budget_usage.queries, 0);
});

test('abort or time out a pending initial authorization without starting a read', { timeout: 4000 }, async () => {
  for (const code of ['CANCELLED', 'TIMEOUT']) {
    const parent = new AbortController();
    const entered = Promise.withResolvers();
    const input = code === 'TIMEOUT' ? { ...goal, budget: { timeout_ms: 100 } } : goal;
    const pending = startAnalysis(model, input, {
      signal: parent.signal,
      authorize(_plan, signal) {
        entered.resolve(signal);
        return new Promise(() => {});
      },
    });
    const rejected = assert.rejects(pending, { code });
    const active = await entered.promise;
    if (code === 'CANCELLED') parent.abort();
    await rejected;
    assert.equal(active.aborted, true);
  }
});

test('uncovered periods and unsupported ratios yield no quantitative claims', async () => {
  let reads = 0;
  const read = async () => { reads++; return []; };
  const uncovered = { ...snapshot, coverage: { start: '2026-10-02', end_exclusive: goal.period.end_exclusive } };
  const { coverage, ...unknown } = snapshot;
  const dateScope = [...policy.constraints, { column: 'sold_on', op: 'gte', value: '2026-10-02' }];
  const cases = [[goal, uncovered, 'OUTSIDE_COVERAGE'], [goal, unknown, 'COVERAGE_UNKNOWN'],
    [goal, snapshot, 'COVERAGE_UNKNOWN', dateScope], [ratioGoal, snapshot, 'RATIO_CONTRIBUTIONS_NOT_AUTHORIZED']];
  for (const [input, source, warning, constraints = policy.constraints] of cases) {
    const session = await open(input, host(read, { snapshot: source, constraints }));
    assert.equal(session.result.outcome, 'insufficient_data');
    assert.deepEqual(session.result.claims, []);
    assert.ok(session.result.warnings.includes(warning), warning);
  }
  assert.equal(reads, 0);
});

test('a zero total change keeps absolute contributions and suppresses relative shares', async () => {
  const balanced = seed + "UPDATE sales SET amount = 1.85 WHERE sale_id = 7";
  await withFixture(direct, balanced, file => withDirect(direct, file, async read => {
    const session = await open(goal, host(read));
    assert.equal(session.status, 'completed');
    assert.ok(session.result.warnings.includes('ZERO_TOTAL_CHANGE'));
    assert.deepEqual(values(session.result.claims), [
      ['West', '-5.10', '0.00'], ['South', '4.20', '0.00'], ['East', '0.85', '0.00'], ['North', '0.05', '0.00'],
    ]);
    assert.ok(session.result.claims.every(claim => claim.contribution_share === null));
    const top = await open({ ...goal, budget: { top_k: 1 } }, host(read));
    assert.deepEqual(top.result.remainders.map(item => [item.delta, item.contribution_share]), [['5.10', null]]);
  }));
});

test('stop when a fresh grant points to another snapshot or row policy', async () => {
  for (const [revision, code] of [
    [{ snapshot: { ...snapshot, id: 'new-snapshot' } }, 'INVALID_SOURCE'],
    [{ constraints: [{ column: 'paid', op: 'eq', value: 'false' }], reuse: { ...reuse, policy_version: 'void' } },
      'ACCESS_DENIED'],
  ]) {
    await withSales(async read => {
      let reads = 0;
      const guardedRead = (...args) => { reads++; return read(...args); };
      const changing = { authorize: () => ({ ...policy, read: guardedRead, ...(reads && revision) }) };
      const session = await open(goal, changing);
      assert.equal(session.status, 'failed');
      assert.equal(session.error, code);
      assert.equal(session.result, undefined);
      assert.equal(reads, 1);
    });
  }
});

test('do not publish group contributions that do not reconcile with the total', async () => {
  await withSales(async read => {
    let changed = false;
    const inconsistent = async (...args) => (await read(...args)).map(row => {
      if (row.d0 !== 'South' || typeof row.m0_0 !== 'string') return row;
      changed = true;
      return { ...row, m0_0: '99.99' };
    });
    const session = await open(goal, host(inconsistent));
    assert.equal(changed, true);
    assert.ok(['failed', 'partial'].includes(session.status));
    assert.deepEqual(byRegion(session.result?.claims ?? []), []);
  });
});

test('report invalid source grain without publishing a partial total', async () => {
  const duplicated = seed + `INSERT INTO sales SELECT * FROM sales WHERE workspace_id = 'cedar' AND sale_id = 2;`;
  await withFixture(direct, duplicated, file => withDirect(direct, file, async read => {
    const session = await open(goal, host(read));
    assert.equal(session.status, 'failed');
    assert.equal(session.error, 'INVALID_GRAIN');
    assert.equal(session.result, undefined);
  }));
});

test('a host query budget covers the complete session', async () => {
  let reads = 0;
  await withSales(async read => {
    const capped = host((...args) => { reads++; return read(...args); }, {}, { max_queries: 1 });
    const session = await open(goal, capped);
    assert.equal(session.status, 'failed');
    assert.equal(session.error, 'LIMIT_EXCEEDED');
    assert.equal(session.result, undefined);
    assert.ok(reads <= 1);
    assert.ok(session.budget_usage.queries <= 1);
    reads = 0;
    const spare = host((...args) => { reads++; return read(...args); }, {}, { max_queries: 3 });
    const partial = await open(goal, spare);
    assert.equal(partial.status, 'partial');
    assert.ok(partial.result.warnings.includes('QUERY_BUDGET_LIMIT'));
    assert.deepEqual(partial.result.claims.map(claim => [claim.group, claim.delta]), [[{}, '1.15']]);
    assert.equal(reads, 2);
    assert.equal(partial.budget_usage.queries, 2);
  });
});

test('repeated diagnoses reuse validation through the owner runtime with the result cache disabled', async () => {
  await withSales(async read => {
    const emitted = [];
    const runtime = createAnalyticsRuntime();
    try {
      const owner = runtime.host(host((sql, ...args) => {
        emitted.push(/HAVING count\(\*\) > 1/.test(sql));
        return read(sql, ...args);
      }));
      const first = await open(goal, owner);
      assert.equal(first.status, 'completed');
      assert.equal(emitted.filter(Boolean).length, 1);
      emitted.length = 0;
      const second = await open(goal, owner);
      assert.equal(second.status, 'completed');
      assert.deepEqual(values(second.result.claims), values(first.result.claims));
      assert.ok(emitted.length > 0);
      assert.ok(emitted.every(value => !value));
      assert.equal(runtime.health().cache_entries, 0);
    } finally {
      await runtime.close();
    }
  });
});

test('cancel an in-flight read without publishing draft claims', { timeout: 4000 }, async () => {
  const entered = Promise.withResolvers();
  const read = (_sql, _bindings, signal) => {
    entered.resolve(signal);
    return new Promise((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  };
  const handle = await startAnalysis(model, goal, host(read));
  try {
    const signal = await entered.promise;
    assert.ok(['running', 'verifying'].includes(handle.getStatus().status));
    assert.equal(handle.getStatus().result, undefined);
    handle.cancel();
    const session = await handle.result;
    assert.equal(session.status, 'cancelled');
    assert.equal(handle.getStatus().error, 'CANCELLED');
    assert.equal(session.result, undefined);
    assert.equal(signal.aborted, true);
  } finally {
    handle.cancel();
  }
});

test('publish a terminal timeout when an owner read ignores its signal', { timeout: 5000 }, async () => {
  const entered = Promise.withResolvers();
  const held = Promise.withResolvers();
  const read = (_sql, _bindings, signal) => {
    entered.resolve(signal);
    return held.promise;
  };
  const handle = await startAnalysis(model, { ...goal, budget: { timeout_ms: 300 } }, host(read));
  try {
    const signal = await entered.promise;
    const session = await handle.result;
    assert.equal(session.status, 'failed');
    assert.equal(session.error, 'TIMEOUT');
    assert.equal(session.result, undefined);
    assert.equal(signal.aborted, true);
    assert.strictEqual(handle.getStatus(), session);
  } finally {
    held.resolve([]);
    handle.cancel();
  }
});

test('run the checked-in diagnosis example as an independent client', () => {
  const script = fileURLToPath(new URL('../examples/diagnose-change.mjs', import.meta.url));
  const session = JSON.parse(execFileSync(process.execPath, [script], { encoding: 'utf8' }));
  assert.equal(session.result.outcome, 'verified');
  assert.deepEqual(values(session.result.claims),
    [['South', '6.25', '5.20'], ['West', '-1.10', '5.20'], ['North', '0.05', '5.20']]);
});

// Independent integer-cent / rational calculation from the fixture. With
// N0/D0 = 900719925474099920/3 and N1/D1 = 900719925474100035/4 in cents,
// each cell is ((n1-n0)*(D0+D1) - (d1-d0)*(N0+N1)) / (2*D0*D1) cents.
// The four cells tie on the one remaining rounding unit; East gets it by key.
const ratioDelta = '-750599937895082.97916667';
const ratioRows = [
  ['South', '-1501199875790165.40416667', ratioDelta],
  ['West', '750599937895081.82708333', ratioDelta],
  ['East', '0.58333334', ratioDelta],
  ['North', '0.01458333', ratioDelta],
];
const ratioShares = [1.9999999999999993, -0.9999999999999984, -7.771561172376093e-16, -1.9428902930940232e-17];
const ratioUnits = decimal => BigInt(decimal.replace('.', ''));
const opposing = decimal => decimal.startsWith('-') ? decimal.slice(1) : '-' + decimal;
const noComponents = result => assert.doesNotMatch(JSON.stringify(result),
  /ratio_components|numerator|denominator|9007199254740993\.10|9007199254740993\.15/);

test('a truncated ratio uses exact shares before conversion and reconciles at the displayed scale', async () => {
  await withSales(async read => {
    const session = await open({ ...ratioGoal, budget: { top_k: 2 } }, ratioHost(read));
    const { claims, remainders } = session.result;
    assert.deepEqual(values(claims), ratioRows.slice(0, 2));
    const [other] = remainders;
    assert.equal(other.delta, '0.59791667');
    assert.equal(other.omitted_groups, 2);
    assert.equal(other.type, 'ratio_contribution');
    assert.ok(Math.abs(other.contribution_share - (ratioShares[2] + ratioShares[3])) < 1e-29);
    assert.equal(byRegion(claims).reduce((sum, part) => sum + ratioUnits(part.delta), ratioUnits(other.delta)),
      ratioUnits(ratioDelta));
    noComponents(session);
  });
});

for (const [name, engine, connect] of routes) {
  test(name + ' reconciles an authorized ratio with exact rounded contributions and private components', async () => {
    await withSales(async read => {
      const owner = ratioHost(read);
      const session = await open(ratioGoal, owner);
      assert.equal(session.status, 'completed');
      assert.equal(session.result.outcome, 'verified');
      assert.deepEqual(values(session.result.claims), ratioRows);
      const total = session.result.claims.find(claim => !Object.keys(claim.group).length);
      assert.deepEqual([total?.delta, total?.total_delta], [ratioDelta, ratioDelta]);
      assert.ok(session.result.claims.every(claim =>
        claim.type === 'ratio_contribution' && claim.verification === 'reconciled' && claim.unit === 'USD/unit'
        && claim.evidence_ids.length > 0 && claim.causal_claim === false));
      const regions = byRegion(session.result.claims);
      assert.equal(regions.reduce((sum, claim) => sum + ratioUnits(claim.delta), 0n), ratioUnits(total.delta));
      assert.ok(regions.every((claim, i) =>
        Math.abs(claim.contribution_share - ratioShares[i]) < Math.abs(ratioShares[i]) * 1e-12));
      noComponents(session);

      const chart = await analyze(model, {
        dataset: model.dataset, version: model.version, mode: 'exact', metrics: [ratioGoal.metric], group_by: [],
        period: { ...ratioGoal.baseline_period, timezone: 'UTC' }, budget: { max_rows: 1, timeout_ms: 5000 },
      }, owner);
      assert.deepEqual(chart.rows, [{ unit_price: '3002399751580333.06666667' }]);
      noComponents(chart);
    }, engine, connect);
  });
}

test('swapping the observed periods reverses the displayed ratio changes exactly', async () => {
  const reversed = seed + `
    UPDATE sales SET sold_on = CASE
      WHEN month(sold_on) = 10 THEN sold_on + INTERVAL '1 month'
      WHEN month(sold_on) = 11 THEN sold_on - INTERVAL '1 month'
      ELSE sold_on END;
  `;
  await withFixture(direct, reversed, file => withDirect(direct, file, async read => {
    const session = await open(ratioGoal, ratioHost(read));
    assert.equal(session.result.outcome, 'verified');
    assert.deepEqual(values(session.result.claims), ratioRows.map(([group, delta, total]) =>
      [group, opposing(delta), opposing(total)]));
  }));
});

test('an exact nonzero half-unit change rounds to even without inventing zero change', async () => {
  const halfUnit = seed + `
    UPDATE sales SET amount = CASE sale_id WHEN 1 THEN 0.01 WHEN 2 THEN 0.02 ELSE 0 END,
      units = CASE sale_id WHEN 1 THEN 1999998 WHEN 2 THEN 1999997 ELSE 1 END;
  `;
  await withFixture(direct, halfUnit, file => withDirect(direct, file, async read => {
    const session = await open(ratioGoal, ratioHost(read));
    assert.equal(session.result.outcome, 'verified');
    const total = session.result.claims.find(claim => !Object.keys(claim.group).length);
    assert.deepEqual([total.delta, total.total_delta, total.contribution_share], ['0.00000000', '0.00000000', 1]);
    assert.ok(!session.result.warnings.includes('ZERO_TOTAL_CHANGE'));
  }));
});

test('require trusted ratio opt-in and full coverage before issuing SQL', async () => {
  let readCount = 0;
  const read = async () => { readCount++; return []; };
  await assert.rejects(startAnalysis(model, { ...ratioGoal, allow_ratio_contributions: true }, host(read)),
    { code: 'INVALID_REQUEST' });
  await assert.rejects(startAnalysis(model, ratioGoal, { ...host(read), allow_ratio_contributions: 'true' }),
    { code: 'ACCESS_DENIED' });

  const uncovered = { ...snapshot, coverage: { ...snapshot.coverage, start: '2026-10-02' } };
  const session = await open(ratioGoal, ratioHost(read, { snapshot: uncovered }));
  assert.equal(session.result.outcome, 'insufficient_data');
  assert.deepEqual(session.result.claims, []);
  assert.ok(session.result.warnings.includes('OUTSIDE_COVERAGE'));
  assert.equal(readCount, 0);
});

test('ratio needs nonmissing components and positive aggregate denominators in both periods', async () => {
  for (const [change, warning] of [
    ["DELETE FROM sales WHERE sold_on < DATE '2026-11-01';", 'MISSING_RATIO_COMPONENTS'],
    ["UPDATE sales SET units = 0 WHERE sold_on < DATE '2026-11-01';", 'UNDEFINED_RATIO'],
    ["UPDATE sales SET units = -1 WHERE sold_on >= DATE '2026-11-01';", 'UNDEFINED_RATIO'],
  ]) {
    await withFixture(direct, seed + change, file => withDirect(direct, file, async read => {
      const session = await open(ratioGoal, ratioHost(read));
      assert.equal(session.status, 'completed');
      assert.equal(session.result.outcome, 'insufficient_data');
      assert.deepEqual(session.result.claims, []);
      assert.ok(session.result.warnings.includes(warning), warning);
      noComponents(session);
    }));
  }
});

test('an observed group with zero denominator suppresses that entire dimension', async () => {
  const zeroInNorth = seed + 'UPDATE sales SET units = 0 WHERE sale_id = 2;';
  await withFixture(direct, zeroInNorth, file => withDirect(direct, file, async read => {
    const session = await open(ratioGoal, ratioHost(read));
    assert.equal(session.status, 'partial');
    assert.equal(session.result.outcome, 'partial');
    assert.ok(session.result.warnings.includes('UNDEFINED_RATIO_DIMENSION'));
    assert.deepEqual(session.result.claims.map(claim => [claim.type, claim.group, claim.delta]),
      [['ratio_contribution', {}, '0.38333333']]);
    noComponents(session);
  }));
});

test('an independently aggregated ratio rejects a changed group denominator', async () => {
  await withSales(async read => {
    let changed = false;
    const inconsistent = async (...args) => (await read(...args)).map(row => {
      if (row.d0 !== 'South' || typeof row.m0_1 !== 'string') return row;
      changed = true;
      return { ...row, m0_1: '3' };
    });
    const session = await open(ratioGoal, ratioHost(inconsistent));
    assert.equal(changed, true);
    assert.equal(session.status, 'failed');
    assert.equal(session.error, 'INCOMPLETE_SOURCE');
    assert.equal(session.result, undefined);
  });
});

test('a ratio query budget can publish only the verified total', async () => {
  await withSales(async read => {
    let readCount = 0;
    const owner = ratioHost((...args) => { readCount++; return read(...args); }, {}, { max_queries: 3 });
    const session = await open(ratioGoal, owner);
    assert.equal(session.status, 'partial');
    assert.equal(session.result.outcome, 'partial');
    assert.ok(session.result.warnings.includes('QUERY_BUDGET_LIMIT'));
    assert.deepEqual(session.result.claims.map(claim => [claim.type, claim.group, claim.delta]),
      [['ratio_contribution', {}, ratioDelta]]);
    assert.equal(readCount, 2);
    assert.equal(session.budget_usage.queries, 2);
  });
});

test('a permitted ratio reuses snapshot checks without reuse of ratio authorization', async () => {
  await withSales(async read => {
    const emitted = [];
    const countChecks = (sql, ...args) => {
      emitted.push(/HAVING count\(\*\) > 1/.test(sql));
      return read(sql, ...args);
    };
    const runtime = createAnalyticsRuntime();
    try {
      const allowed = runtime.host(ratioHost(countChecks));
      const first = await open(ratioGoal, allowed);
      assert.deepEqual(values(first.result.claims), ratioRows);
      assert.equal(emitted.filter(Boolean).length, 1);
      emitted.length = 0;
      const again = await open(ratioGoal, allowed);
      assert.deepEqual(values(again.result.claims), ratioRows);
      assert.ok(emitted.length > 0 && emitted.every(check => !check));
      assert.equal(runtime.health().cache_entries, 0);
      noComponents(again);
      emitted.length = 0;
      const denied = await open(ratioGoal, runtime.host(host(countChecks)));
      assert.equal(denied.result.outcome, 'insufficient_data');
      assert.ok(denied.result.warnings.includes('RATIO_CONTRIBUTIONS_NOT_AUTHORIZED'));
      assert.deepEqual(denied.result.claims, []);
      assert.equal(emitted.length, 0);
    } finally {
      await runtime.close();
    }
  });
});
