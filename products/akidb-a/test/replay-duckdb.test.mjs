// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRollup, createAnalyticsRuntime, getAnalysisEvidence, registerDataset, replayAnalysis, startAnalysis } from 'akidb-a';
import { loadEngine, withDirect, withFixture, withWriter } from './support/duckdb.mjs';

const required = type => ({ type, nullable: false });
const definition = {
  dataset: 'sales', version: 1, grain: ['workspace_id', 'id'], time_field: 'sold_on',
  columns: {
    workspace_id: required('VARCHAR'), id: required('BIGINT'), sold_on: required('DATE'), paid: required('BOOLEAN'),
    region: required('VARCHAR'), channel: required('VARCHAR'), amount: required('DECIMAL(24,2)'),
  },
  dimensions: {
    day: { column: 'sold_on', bucket: 'day', version: 1 }, region: { column: 'region', version: 1 },
    channel: { column: 'channel', version: 1 },
  },
  metrics: { revenue: { aggregation: 'sum', column: 'amount', unit: 'USD', version: 1 } },
};
const model = registerDataset(definition);
const span = (start, end_exclusive) => ({ start, end_exclusive });
const shared = { dataset: model.dataset, metric: 'revenue',
  baseline_period: span('2026-03-01', '2026-03-08'), period: span('2026-03-08', '2026-03-15') };
const diagnosis = { ...shared, goal: 'diagnose_change', allowed_dimensions: ['region', 'channel'],
  drill_down: true, budget: { top_k: 1 } };
const anomaly = { ...shared, goal: 'discover_anomaly', time_dimension: 'day' };
const snapshot = { id: 'retained-sales', observed_at: '2026-03-16T00:00:00Z', complete: true,
  coverage: span(shared.baseline_period.start, shared.period.end_exclusive) };
const reuse = { principal_id: 'analyst', policy_version: 'paid-v1', source_version: 'sales-v1', data_revision: 'march-v1' };

const dates = [4.5, 5, 5.5, 5.25, 4.75, 5, 5, 5, 15, 15, 15, 5, 5, 5].map((value, i) =>
  `(${i}, DATE '2026-03-${String(i + 1).padStart(2, '0')}', ${value})`);
const seed = `
CREATE TABLE sales(workspace_id VARCHAR COLLATE NOCASE, id BIGINT, sold_on DATE,
  paid BOOLEAN, region VARCHAR, channel VARCHAR, amount DECIMAL(24,2));
INSERT INTO sales
 SELECT 'cedar', 3*i + line_id, sold_on, true, region, channel,
   CASE WHEN line_id = 1 THEN web ELSE extra END
 FROM (VALUES ${dates.join(',')}) d(i, sold_on, web),
      (VALUES (1, 'West', 'web', 0), (2, 'West', 'store', 1), (3, 'East', 'store', 4)) r(line_id, region, channel, extra);
INSERT INTO sales VALUES
 ('CEDAR', 100, DATE '2026-03-09', true, 'foreign', 'external', 50000),
 ('cedar', 101, DATE '2026-03-09', false, 'unpaid', 'external', 60000);
`;

const engine = loadEngine();
const withSales = (fn, change = '') => withFixture(engine, seed + change, path => withDirect(engine, path, fn));
const run = async (goal, host) => (await startAnalysis(model, goal, host)).result;

function owner(read, { retain = true, scope = reuse, amend = () => ({}) } = {}) {
  const approvals = [];
  const reads = [];
  const host = {
    ...(retain && { retain_for_replay: true }),
    authorize(plan, _signal, operation) {
      const authorization = { plan, operation };
      approvals.push(authorization);
      return {
        dataset: model, workspace_id: 'cedar', metrics: ['revenue'], dimensions: ['day', 'region', 'channel'],
        constraints: [{ column: 'paid', op: 'eq', value: 'true' }], snapshot,
        budget: { max_rows: 100, max_bytes: 65_536, timeout_ms: 5000 },
        ...(scope && { reuse: scope }), ...amend(plan),
        read(...args) {
          reads.push(authorization);
          return read(...args);
        },
      };
    },
  };
  return { host, approvals, reads };
}

function claimValues({ result }) {
  return result.claims.map(({ group, delta, contribution_share }) => ({ group, delta, contribution_share }));
}

function seriesValues({ result }) {
  const { evidence_ids, ...series } = result.series;
  return series;
}

test('retained diagnosis and anomaly sessions replay with new identities and stable result fingerprints', async () => {
  await withSales(async read => {
    for (const goal of [diagnosis, anomaly]) {
      const from = owner(read);
      const original = await run(goal, from.host);
      assert.equal(original.status, 'completed');
      assert.equal(original.result.outcome, 'verified');
      assert.ok(Object.isFrozen(original) && Object.isFrozen(original.result) && Object.isFrozen(original.result.evidence));
      const { manifest, evidence } = original.result;
      assert.equal(manifest.replay_of, undefined);
      assert.equal(manifest.replay_unavailable, undefined);
      assert.match(manifest.result_fingerprint, /^[a-f0-9]{64}$/);
      if (goal === diagnosis) {
        assert.deepEqual(claimValues(original), [
          { group: {}, delta: '30.00', contribution_share: 1 },
          { group: { region: 'West' }, delta: '30.00', contribution_share: 1 },
          { group: { region: 'West', channel: 'web' }, delta: '30.00', contribution_share: 1 },
        ]);
      } else {
        assert.deepEqual(original.result.series.anomalies.map(({ period, observed }) => [period, observed]), [
          ['2026-03-09', '20.00'], ['2026-03-10', '20.00'], ['2026-03-11', '20.00'],
        ]);
      }

      const to = owner(read);
      const equivalent = registerDataset(structuredClone(definition));
      // An equivalent registration can be supplied with its own current grant.
      const handle = await replayAnalysis(equivalent, original, {
        ...to.host, authorize: (...args) => ({ ...to.host.authorize(...args), dataset: equivalent }),
      });
      const replay = await handle.result;
      assert.equal(replay.status, 'completed');
      assert.equal(replay.session_id, handle.id);
      assert.notEqual(replay.session_id, original.session_id);
      assert.notEqual(replay.result.manifest.manifest_id, manifest.manifest_id);
      assert.equal(replay.result.manifest.replay_of, original.session_id);
      assert.equal(replay.result.manifest.result_fingerprint, manifest.result_fingerprint);
      assert.equal(replay.result.manifest.plan_fingerprint, manifest.plan_fingerprint);
      assert.equal(replay.result.evidence.length, evidence.length);
      for (const [i, record] of replay.result.evidence.entries()) {
        assert.notEqual(record.evidence_id, evidence[i].evidence_id);
        assert.notEqual(record.query_id, evidence[i].query_id);
        assert.equal(record.manifest_ref, replay.result.manifest.manifest_id);
        assert.equal(record.query_fingerprint, evidence[i].query_fingerprint);
      }
      const project = goal === diagnosis ? claimValues : seriesValues;
      assert.deepEqual(project(replay), project(original));
      assert.equal(to.reads.length, from.reads.length);
      assert.ok(to.reads.every(receipt => to.approvals.includes(receipt)));
    }
  });
});

test('explicit single-branch diagnosis preserves the legacy fingerprints', async () => {
  await withSales(async read => {
    const legacy = await run(diagnosis, owner(read).host);
    const explicit = await run({ ...diagnosis, max_branches: 1 }, owner(read).host);
    assert.equal(legacy.status, 'completed');
    assert.equal(explicit.status, 'completed');
    assert.equal(explicit.result.manifest.plan_fingerprint, legacy.result.manifest.plan_fingerprint);
    assert.equal(explicit.result.manifest.result_fingerprint, legacy.result.manifest.result_fingerprint);
    assert.deepEqual(explicit.result.claim_graph, legacy.result.claim_graph);
  });
});

test('evidence retrieval reauthorizes the exact filtered branch without issuing a query', async () => {
  await withSales(async read => {
    const original = await run(diagnosis, owner(read).host);
    assert.equal(original.status, 'completed');
    const leaf = original.result.evidence.at(-1);
    const { host, approvals, reads } = owner(read);
    assert.deepEqual(await getAnalysisEvidence(model, original, leaf.evidence_id, host), leaf);
    assert.ok(approvals.some(({ plan, operation }) => operation === 'analyze' &&
      plan.group_by.length === 1 && plan.group_by[0] === 'channel' && plan.period.start === shared.period.start &&
      plan.filters.length === 1 && plan.filters[0].dimension === 'region' && plan.filters[0].value === 'West'));
    await assert.rejects(getAnalysisEvidence(model, original, 'missing-evidence', host), { code: 'UNKNOWN_EVIDENCE' });
    assert.equal(reads.length, 0);

    const denied = owner(read, { amend: plan => plan.filters?.length ? { dimensions: ['day', 'region'] } : {} });
    await assert.rejects(getAnalysisEvidence(model, original, leaf.evidence_id, denied.host), { code: 'ACCESS_DENIED' });
    await assert.rejects(replayAnalysis(model, original, denied.host), { code: 'ACCESS_DENIED' });
    assert.equal(denied.reads.length, 0);
  });
});

test('a published partial diagnosis replays the same bounded result', async () => {
  await withSales(async read => {
    const goal = { ...diagnosis, budget: { top_k: 1, max_queries: 5 } };
    const original = await run(goal, owner(read).host);
    assert.equal(original.status, 'partial');
    assert.ok(original.result.warnings.includes('QUERY_BUDGET_LIMIT'));
    const { host, reads } = owner(read);
    const replay = await (await replayAnalysis(model, original, host)).result;
    assert.equal(replay.status, 'partial');
    assert.deepEqual(claimValues(replay), claimValues(original));
    assert.deepEqual(replay.result.warnings, original.result.warnings);
    assert.equal(replay.result.manifest.result_fingerprint, original.result.manifest.result_fingerprint);
    assert.equal(replay.result.manifest.replay_of, original.session_id);
    assert.equal(reads.length, 4);
  });
});

test('two-branch replay reauthorizes every retained path and preserves evidence order', async () => {
  const change = `UPDATE sales SET amount = amount + 4
    WHERE region = 'East' AND sold_on >= DATE '2026-03-08';`;
  await withSales(async read => {
    const goal = { ...diagnosis, max_branches: 2, budget: { top_k: 2 } };
    const from = owner(read);
    const original = await run(goal, from.host);
    assert.equal(original.status, 'completed', JSON.stringify(original));
    assert.equal(original.result.outcome, 'verified');
    assert.equal(original.budget_usage.queries, 8);
    const { claims, evidence, manifest } = original.result;
    assert.equal(claims[0].delta, '58.00');
    const east = claims.find(claim => claim.group.region === 'East' && claim.group.channel === 'store');
    const west = claims.find(claim => claim.group.region === 'West' && claim.group.channel === 'web');
    assert.equal(east.delta, '28.00');
    assert.equal(west.delta, '30.00');
    assert.notEqual(east.parent_claim_id, west.parent_claim_id);
    assert.deepEqual(west.evidence_ids.slice(-2), evidence.slice(4, 6).map(item => item.evidence_id));
    assert.deepEqual(east.evidence_ids.slice(-2), evidence.slice(6, 8).map(item => item.evidence_id));

    const to = owner(read);
    const replay = await (await replayAnalysis(model, original, to.host)).result;
    assert.equal(replay.status, 'completed');
    assert.equal(replay.result.manifest.replay_of, original.session_id);
    assert.equal(replay.result.manifest.result_fingerprint, manifest.result_fingerprint);
    assert.equal(replay.result.manifest.plan_fingerprint, manifest.plan_fingerprint);
    assert.deepEqual(claimValues(replay), claimValues(original));
    assert.deepEqual(replay.result.claim_graph, original.result.claim_graph);
    assert.deepEqual(to.reads.map(({ plan }) => plan.filters), from.reads.map(({ plan }) => plan.filters));
    assert.equal(to.reads.length, 8);

    const denied = owner(read, { amend: plan => plan.filters?.some(filter =>
      filter.dimension === 'region' && filter.value === 'East') ? { dimensions: ['day', 'region'] } : {} });
    assert.equal(await getAnalysisEvidence(model, original, west.evidence_ids.at(-1), denied.host),
      evidence[5]);
    await assert.rejects(getAnalysisEvidence(model, original, east.evidence_ids.at(-1), denied.host),
      { code: 'ACCESS_DENIED' });
    await assert.rejects(replayAnalysis(model, original, denied.host), { code: 'ACCESS_DENIED' });
    assert.equal(denied.reads.length, 0);
  }, change);
});

test('replay of a query-capped two-branch diagnosis reproduces the first completed path', async () => {
  const change = `UPDATE sales SET amount = amount + 4
    WHERE region = 'East' AND sold_on >= DATE '2026-03-08';`;
  await withSales(async read => {
    const goal = { ...diagnosis, max_branches: 2, budget: { top_k: 2, max_queries: 7 } };
    const original = await run(goal, owner(read).host);
    assert.equal(original.status, 'partial', JSON.stringify(original));
    assert.equal(original.budget_usage.queries, 6);
    assert.ok(original.result.warnings.includes('QUERY_BUDGET_LIMIT'));
    assert.ok(original.result.claims.some(claim => claim.group.region === 'West' && claim.group.channel === 'web'));
    assert.ok(!original.result.claims.some(claim => claim.group.region === 'East' && Object.hasOwn(claim.group, 'channel')));
    const to = owner(read);
    const replay = await (await replayAnalysis(model, original, to.host)).result;
    assert.equal(replay.status, 'partial');
    assert.equal(replay.result.manifest.result_fingerprint, original.result.manifest.result_fingerprint);
    assert.deepEqual(replay.result.claim_graph, original.result.claim_graph);
    assert.equal(to.reads.length, 6);
  }, change);
});

test('two-branch replay preserves a second branch whose second read hit capacity', async () => {
  const change = `UPDATE sales SET amount = amount + 4
    WHERE region = 'East' AND sold_on >= DATE '2026-03-08';`;
  await withSales(async read => {
    const goal = { ...diagnosis, max_branches: 2, budget: { top_k: 2 } };
    let calls = 0;
    const from = owner((...args) => {
      if (++calls === 8) throw Object.assign(new Error('capacity'), { code: 'CAPACITY' });
      return read(...args);
    });
    const original = await run(goal, from.host);
    assert.equal(original.status, 'partial', JSON.stringify(original));
    assert.equal(original.budget_usage.queries, 8);
    assert.equal(original.result.evidence.length, 6);
    assert.deepEqual(original.result.warnings, ['DIMENSION_CELL_LIMIT']);
    const to = owner(read);
    const replay = await (await replayAnalysis(model, original, to.host)).result;
    assert.equal(replay.status, 'partial', JSON.stringify(replay));
    assert.equal(replay.result.manifest.result_fingerprint, original.result.manifest.result_fingerprint);
    assert.deepEqual(replay.result.claim_graph, original.result.claim_graph);
    assert.equal(replay.budget_usage.queries, 7);
    assert.equal(to.reads.length, 7);
    assert.ok(to.approvals.some(({ plan }) => plan.filters?.some(filter => filter.value === 'East') &&
      plan.period.start === goal.period.start));
    assert.ok(!to.reads.some(({ plan }) => plan.filters?.some(filter => filter.value === 'East') &&
      plan.period.start === goal.period.start));
  }, change);
});

test('default nonretention, absent owner reuse scope and cloned results cannot start replay', async () => {
  await withSales(async read => {
    for (const options of [{ retain: false, scope: null }, { scope: null }]) {
      const { host, reads, approvals } = owner(read, options);
      const original = await run(anomaly, host);
      assert.equal(original.status, 'completed');
      assert.match(original.result.manifest.replay_unavailable, /\S/);
      const readCount = reads.length;
      const authorizations = approvals.length;
      await assert.rejects(replayAnalysis(model, original, host), { code: 'REPLAY_UNAVAILABLE' });
      const evidence = original.result.evidence[0];
      assert.deepEqual(await getAnalysisEvidence(model, original, evidence.evidence_id, host), evidence);
      assert.ok(approvals.length > authorizations);
      assert.equal(reads.length, readCount);
    }
    const original = await run(diagnosis, owner(read).host);
    const { host, reads } = owner(read);
    for (const copy of [structuredClone(original), JSON.parse(JSON.stringify(original)), Object.freeze({ ...original })]) {
      await assert.rejects(replayAnalysis(model, copy, host), { code: 'REPLAY_UNAVAILABLE' });
    }
    assert.equal(reads.length, 0);
  });
});

test('changed source, principal, policy or row scope are rejected before replay or evidence reads', async () => {
  await withSales(async read => {
    const original = await run(diagnosis, owner(read).host);
    const evidenceId = original.result.evidence.at(-1).evidence_id;
    const scenarios = [
      ['ACCESS_DENIED', { metrics: [] }],
      ['ACCESS_DENIED', { reuse: { ...reuse, principal_id: 'other-analyst' } }],
      ['ACCESS_DENIED', { reuse: { ...reuse, policy_version: 'paid-v2' } }],
      ['ACCESS_DENIED', { workspace_id: 'elsewhere' }],
      ['ACCESS_DENIED', { constraints: [] }],
      ['INVALID_SOURCE', { snapshot: { ...snapshot, id: 'another-snapshot' } }],
      ['INVALID_SOURCE', { reuse: { ...reuse, source_version: 'sales-v2' } }],
      ['INVALID_SOURCE', { reuse: { ...reuse, data_revision: 'march-v2' } }],
    ];
    for (const [code, grant] of scenarios) {
      const { host, reads } = owner(read, { amend: () => grant });
      await assert.rejects(replayAnalysis(model, original, host), { code });
      await assert.rejects(getAnalysisEvidence(model, original, evidenceId, host), { code });
      assert.equal(reads.length, 0);
    }
  });
});

test('a different model definition cannot read retained data on the same snapshot', async () => {
  await withSales(async read => {
    const original = await run(anomaly, owner(read).host);
    const altered = structuredClone(definition);
    altered.metrics.revenue.unit = 'EUR';
    const changed = registerDataset(altered);
    const { host, approvals, reads } = owner(read, { amend: () => ({ dataset: changed }) });
    await assert.rejects(replayAnalysis(changed, original, host), { code: 'INVALID_SOURCE' });
    await assert.rejects(getAnalysisEvidence(changed, original, original.result.evidence[0].evidence_id, host),
      { code: 'INVALID_SOURCE' });
    assert.equal(approvals.length, 0);
    assert.equal(reads.length, 0);
  });
});

test('replay reads facts even when the retained original consumed warm runtime cache hits', async () => {
  await withSales(async read => {
    const runtime = createAnalyticsRuntime({ cache_bytes: 65_536 });
    const statements = [];
    let source = read;
    const host = runtime.host(owner((sql, ...args) => {
      statements.push(sql);
      return source(sql, ...args);
    }).host);
    try {
      const cold = await run(anomaly, host);
      assert.equal(cold.status, 'completed');
      const calls = statements.length;
      const initial = runtime.health();
      assert.ok(initial.cache_entries >= 2);
      const warm = await run(anomaly, host);
      assert.equal(warm.status, 'completed');
      assert.equal(runtime.health().hits - initial.hits, 2);
      assert.equal(statements.length, calls);

      const replay = await (await replayAnalysis(model, warm, host)).result;
      assert.equal(replay.status, 'completed');
      assert.equal(replay.result.manifest.result_fingerprint, warm.result.manifest.result_fingerprint);
      assert.equal(runtime.health().hits - initial.hits, 2);
      assert.equal(statements.length - calls, 2);
      assert.ok(statements.slice(calls).every(sql => sql.includes('"sales"')));

      await withSales(async changed => {
        source = changed;
        const before = statements.length;
        const drift = await (await replayAnalysis(model, warm, host)).result;
        assert.deepEqual([drift.status, drift.error, drift.result], ['failed', 'INVALID_RESULT', undefined]);
        assert.ok(statements.length > before);
        assert.equal(runtime.health().hits - initial.hits, 2);
      }, "UPDATE sales SET amount = amount + 0.05 WHERE id = 10;");
    } finally {
      source = read;
      await runtime.close();
    }
  });
});

test('same-label source drift fails atomically for a changed total and an otherwise invisible historical bucket', async () => {
  await withSales(async read => {
    const originalDiagnosis = await run(diagnosis, owner(read).host);
    const originalAnomaly = await run(anomaly, owner(read).host);
    await withSales(async changed => {
      const control = await run(diagnosis, owner(changed).host);
      assert.notDeepEqual(claimValues(control), claimValues(originalDiagnosis));
      const { host, reads } = owner(changed);
      const replay = await (await replayAnalysis(model, originalDiagnosis, host)).result;
      assert.ok(reads.length > 0);
      assert.deepEqual([replay.status, replay.error, replay.result], ['failed', 'INVALID_RESULT', undefined]);
    }, "UPDATE sales SET amount = amount + 1 WHERE id = 25;");
    await withSales(async changed => {
      const control = await run(anomaly, owner(changed).host);
      assert.deepEqual(seriesValues(control), seriesValues(originalAnomaly));
      const { host, reads } = owner(changed);
      const replay = await (await replayAnalysis(model, originalAnomaly, host)).result;
      assert.ok(reads.length > 0);
      assert.deepEqual([replay.status, replay.error, replay.result], ['failed', 'INVALID_RESULT', undefined]);
    }, "UPDATE sales SET amount = amount + 0.05 WHERE id = 10;");
  });
});

function pausedRead(read) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { host } = owner(async (sql, bindings, signal) => {
    entered.resolve();
    await release.promise;
    signal.throwIfAborted();
    return read(sql, bindings, signal);
  });
  return { host, proceed: release.resolve,
    wait(handle) {
      return Promise.race([entered.promise, handle.result.then(({ status, error }) => {
        assert.fail(`session ended before a read (${status}, ${error})`);
      })]);
    },
  };
}

test('cancellation retains no draft and does not invalidate an already published original', { timeout: 4000 }, async () => {
  await withSales(async read => {
    const pausedOriginal = pausedRead(read);
    const initial = await startAnalysis(model, anomaly, pausedOriginal.host);
    await pausedOriginal.wait(initial);
    initial.cancel();
    pausedOriginal.proceed();
    const cancelled = await initial.result;
    assert.deepEqual([cancelled.status, cancelled.error, cancelled.result], ['cancelled', 'CANCELLED', undefined]);
    const auditable = owner(read);
    await assert.rejects(replayAnalysis(model, cancelled, auditable.host), { code: 'REPLAY_UNAVAILABLE' });
    assert.equal(auditable.reads.length, 0);

    const original = await run(anomaly, owner(read).host);
    const pausedReplay = pausedRead(read);
    const handle = await replayAnalysis(model, original, pausedReplay.host);
    await pausedReplay.wait(handle);
    handle.cancel();
    pausedReplay.proceed();
    const replay = await handle.result;
    assert.deepEqual([replay.status, replay.error, replay.result], ['cancelled', 'CANCELLED', undefined]);
    const retry = await (await replayAnalysis(model, original, owner(read).host)).result;
    assert.equal(retry.status, 'completed');
    assert.equal(retry.result.manifest.replay_of, original.session_id);
    assert.equal(retry.result.manifest.result_fingerprint, original.result.manifest.result_fingerprint);
  });
});

async function withMissingRollup(runTest) {
  const catalog = registerDataset({ ...definition, rollups: {
    daily: { version: 1, dimensions: ['day', 'region', 'channel'], metrics: ['revenue'] },
  } });
  await withFixture(engine, seed, file => withWriter(engine, file, async writer => {
    const permit = { ...owner(writer.execute).host.authorize({}, undefined, 'analyze'), dataset: catalog };
    const rollup = await buildRollup(catalog, { rollup: 'daily', budget: { max_rows: 100, timeout_ms: 5000 } }, {
      authorize: () => ({ ...permit, transaction: writer.transaction }),
    });
    await writer.execute(`DROP TABLE main."akidb_a_${rollup.id.slice(0, 40)}"`);
    await runTest(catalog, writer, permit, rollup);
  }));
}

test('replay preserves the partial query boundary when the original rollup failed', async t => {
  await withMissingRollup(async (catalog, writer, permit, rollup) => {
    let physicalReads = 0;
    const host = { retain_for_replay: true, authorize: () => ({ ...permit, rollups: [rollup],
      read(...args) { physicalReads++; return writer.execute(...args); },
    }) };
    for (const [description, limit, originalReads, replayReads] of [
      ['no credits remain to start a dimension pair', 4, 4, 2],
      ['only one credit remains before a dimension pair', 5, 4, 2],
      ['the first dimension read consumes the final two credits', 6, 6, 3],
      ['the cap blocks a fallback within a dimension pair', 7, 7, 3],
      ['the second dimension cannot start', 8, 8, 4],
    ]) {
      await t.test(description, async () => {
        physicalReads = 0;
        const source = { ...diagnosis, budget: { ...diagnosis.budget, max_queries: limit } };
        const original = await (await startAnalysis(catalog, source, host)).result;
        assert.equal(original.status, 'partial');
        assert.deepEqual(original.result.warnings, limit === 8
          ? ['TOP_K_TRUNCATED', 'QUERY_BUDGET_LIMIT'] : ['QUERY_BUDGET_LIMIT']);
        assert.equal(original.budget_usage.queries, originalReads);
        assert.equal(physicalReads, originalReads);
        let previous = original;
        for (let i = 1; i <= 2; i++) {
          const replay = await (await replayAnalysis(catalog, previous, host)).result;
          assert.equal(replay.status, 'partial');
          assert.equal(replay.budget_usage.queries, replayReads);
          assert.equal(replay.result.manifest.result_fingerprint, original.result.manifest.result_fingerprint);
          assert.equal(replay.result.manifest.replay_of, previous.session_id);
          assert.equal(physicalReads, originalReads + i * replayReads);
          previous = replay;
        }
      });
    }
  });
});

test('replay preserves an unobserved dimension after owner capacity recovers', async t => {
  await withMissingRollup(async (catalog, writer, permit, rollup) => {
    for (const fallback of [false, true]) {
      for (const logical of [3, 4]) {
        await t.test(`${fallback ? 'fallback' : 'direct'} stops on dimension read ${logical - 2}`, async () => {
          const limit = logical * (fallback ? 2 : 1);
          let reads = 0;
          let authorized = 0;
          let deny = false;
          const host = { retain_for_replay: true, authorize(plan, signal, operation, context) {
            if (context?.purpose === 'replay' && plan.group_by.includes('region')) {
              authorized++;
              if (deny) return null;
            }
            return { ...permit, ...(fallback && { rollups: [rollup] }),
              read(...args) {
                if (++reads === limit) throw Object.assign(new Error('capacity'), { code: 'CAPACITY' });
                return writer.execute(...args);
              },
            };
          } };
          const original = await (await startAnalysis(catalog, diagnosis, host)).result;
          assert.equal(original.status, 'partial');
          assert.deepEqual(original.result.warnings, ['DIMENSION_CELL_LIMIT']);
          assert.equal(original.budget_usage.queries, limit);
          let previous = original;
          for (let i = 1; i <= 2; i++) {
            const replay = await (await replayAnalysis(catalog, previous, host)).result;
            assert.equal(replay.status, 'partial', replay.error);
            assert.equal(replay.result.manifest.result_fingerprint, original.result.manifest.result_fingerprint);
            assert.equal(replay.budget_usage.queries, logical - 1);
            assert.equal(reads, limit + i * (logical - 1));
            assert.equal(authorized, 2 * i * (logical - 2));
            previous = replay;
          }
          deny = true;
          await assert.rejects(replayAnalysis(catalog, previous, host), { code: 'ACCESS_DENIED' });
          assert.equal(reads, limit + 2 * (logical - 1));
        });
      }
    }
  });
});

test('a partial replay still verifies the observed half of an unpublished pair', async () => {
  await withSales(async read => {
    function stopAt(limit) {
      let calls = 0;
      return owner((...args) => {
        if (++calls === limit) throw Object.assign(new Error('capacity'), { code: 'CAPACITY' });
        return read(...args);
      });
    }
    const original = await run(diagnosis, stopAt(4).host);
    assert.equal(original.status, 'partial');
    assert.equal(original.result.evidence.length, 2);
    assert.equal(original.budget_usage.queries, 4);
    async function rejectDrift({ host, reads }) {
      const replay = await (await replayAnalysis(model, original, host)).result;
      assert.deepEqual([replay.status, replay.error, replay.result], ['failed', 'INVALID_RESULT', undefined]);
      assert.equal(reads.length, 3);
    }
    // A new capacity failure on a previously measured step cannot be skipped.
    await rejectDrift(stopAt(3));
    // Renaming a group leaves the published totals unchanged.
    await withSales(changed => rejectDrift(owner(changed)), "UPDATE sales SET region = 'North' WHERE region = 'West';");
  });
});
