// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAnalyticsRuntime, registerDataset, startAnalysis } from 'akidb-a';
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
    [goal, snapshot, 'COVERAGE_UNKNOWN', dateScope], [{ ...goal, metric: 'unit_price' }, snapshot, 'NON_ADDITIVE_METRIC']];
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
