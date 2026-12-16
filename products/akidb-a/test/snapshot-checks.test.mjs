// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { analyze, createAnalyticsRuntime, profileDataset, registerDataset } from 'akidb-a';
import { common, definition, model, permit, policy, seed } from './support/catalog.mjs';
import { loadEngine, withDirect, withFixture, withOwner } from './support/duckdb.mjs';

const reuse = {
  principal_id: 'reader', policy_version: 'policy-1', source_version: 'source-1', data_revision: '1',
};
const count = { ...common, group_by: [], metrics: ['orders'] };
const duplicateCheck = /HAVING count\(\*\) > 1/;
const answer = [{
  valid_source: true, valid_grain: true, valid_relationships: true,
  output_rows: 1n, level_id: 0n, m0_0: '5',
}];

function record(read) {
  const checks = [];
  return {
    checks,
    read(sql, bindings, signal) {
      checks.push(duplicateCheck.test(sql));
      return read(sql, bindings, signal);
    },
  };
}

function managed(runtime, read, fields = {}, signal) {
  return runtime.host({ ...permit(read, { reuse, ...fields }), signal });
}

async function withRuntime(options, run) {
  const runtime = createAnalyticsRuntime(options);
  try { await run(runtime); } finally { await runtime.close(); }
}

function parity(result) {
  const { query_id, elapsed_ms, cache, ...payload } = result;
  return payload;
}

const direct = loadEngine();
const routes = [['DuckDB', direct, withDirect]];
if (process.env.AX_BI_ROOT) routes.push(['AX BI chart-v1', loadEngine(true), withOwner]);

for (const [name, engine, connect] of routes) {
  test(name + ' reuses catalog validation across distinct plans and authorizes every request', async () => {
    await withFixture(engine, seed, path => connect(engine, path, read => withRuntime({}, async runtime => {
      const observed = record(read);
      const operations = [];
      const host = runtime.host({
        authorize(_plan, _signal, operation) {
          operations.push(operation);
          return permit(observed.read, { reuse }).authorize();
        },
      });
      const status = { ...count, group_by: ['status'], metrics: ['orders', 'sales'] };
      const profile = { ...common, field: 'day' };
      const baseline = permit(read, { reuse });
      const expected = [
        await analyze(model, count, baseline),
        await analyze(model, status, baseline),
        await profileDataset(model, profile, baseline),
      ].map(parity);
      assert.deepEqual([
        parity(await analyze(model, count, host)),
        parity(await analyze(model, status, host)),
        parity(await profileDataset(model, profile, host)),
      ], expected);
      assert.deepEqual(operations, ['analyze', 'analyze', 'profile']);
      assert.deepEqual(observed.checks, [true, false, false]);
      assert.equal(runtime.health().snapshot_checks, 1);
      assert.equal(runtime.health().snapshot_checks_reused, 2);
    })));
  });
}

test('only explicitly opted-in managed catalog requests reuse checks', async () => {
  await withRuntime({}, async runtime => {
    const observed = record(async () => answer);
    const unmanaged = permit(observed.read, { reuse });
    const noReuse = managed(runtime, observed.read, { reuse: undefined });
    const optedIn = managed(runtime, observed.read);
    for (const host of [unmanaged, unmanaged, noReuse, optedIn, noReuse, optedIn]) {
      assert.equal((await analyze(model, count, host)).cache, 'disabled');
    }
    assert.deepEqual(observed.checks, [true, true, true, true, true, false]);
    assert.equal(runtime.health().snapshot_checks, 1);
    assert.equal(runtime.health().snapshot_checks_reused, 1);

    const invalid = managed(runtime, observed.read, { reuse: { ...reuse, data_revision: '' } });
    await assert.rejects(analyze(model, count, invalid), { code: 'ACCESS_DENIED' });
    assert.equal(observed.checks.length, 6);
  });
});

test('scope excludes duplicates outside policy but validates them when exposed', async () => {
  await withFixture(direct, seed, path => withDirect(direct, path, read => withRuntime({}, async runtime => {
    const observed = record(read);
    const filtered = { ...count, filters: [{ dimension: 'status', op: 'eq', value: 'paid' }] };
    const permitted = managed(runtime, observed.read);
    const expanded = managed(runtime, observed.read, { constraints: [] });
    assert.deepEqual((await analyze(model, filtered, permitted)).rows, [{ orders: '3' }]);
    assert.deepEqual((await analyze(model, filtered, permitted)).rows, [{ orders: '3' }]);
    // The request's own filter hides the extra row, but the policy includes both order 3 records.
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(analyze(model, filtered, expanded), { code: 'INVALID_GRAIN' });
    }
    assert.deepEqual(observed.checks, [true, false, true, true]);
  })));
});

test('model, workspace, principal, policy, snapshot, source and data versions are bound to proofs', async () => {
  const updated = registerDataset({
    ...definition, metrics: { ...definition.metrics, orders: { ...definition.metrics.orders, version: 2 } },
  });
  const cases = [
    ['model', { dataset: updated }],
    ['workspace', { workspace_id: 'CEDAR' }],
    ['snapshot', { snapshot: { ...policy.snapshot, id: 'replacement' } }],
    ...Object.keys(reuse).map(key => [key, { reuse: { ...reuse, [key]: 'changed' } }]),
  ];
  for (const [label, fields] of cases) {
    await withRuntime({}, async runtime => {
      const observed = record(async () => answer);
      for (const grant of [{}, {}, fields, fields]) {
        await analyze(grant.dataset ?? model, count, managed(runtime, observed.read, grant));
      }
      assert.deepEqual(observed.checks, [true, false, true, false], label);
    });
  }
});

test('relationship sets isolate checks and compare independent of dimension order', async () => {
  const related = registerDataset({
    ...definition,
    relationships: { ...definition.relationships, billing: definition.relationships.account },
    dimensions: { ...definition.dimensions, billing_region: { ...definition.dimensions.region, relationship: 'billing' } },
  });
  await withFixture(direct, seed, path => withDirect(direct, path, read => withRuntime({}, async runtime => {
    const observed = record(read);
    const host = managed(runtime, observed.read, { dataset: related, dimensions: Object.keys(related.dimensions) });
    for (const group_by of [[], ['region'], ['region', 'billing_region'], ['billing_region', 'region']]) {
      const input = { ...count, group_by };
      const result = await analyze(related, input, host);
      assert.deepEqual(parity(result), parity(await analyze(related, input,
        permit(read, { dataset: related, dimensions: Object.keys(related.dimensions) }))));
    }
    assert.deepEqual(observed.checks, [true, true, true, false]);
  })));
});

test('invalid lookup or source types never publish a proof', async () => {
  for (const [change, code] of [
    ["INSERT INTO accounts VALUES ('cedar','A','West')", 'INVALID_RELATIONSHIP'],
    ['DELETE FROM orders; ALTER TABLE orders ALTER amount TYPE DECIMAL(24,3)', 'INVALID_SOURCE'],
  ]) {
    await withFixture(direct, seed + change, path => withDirect(direct, path, read => withRuntime({}, async runtime => {
      const observed = record(read);
      const host = managed(runtime, observed.read);
      const input = { ...count, group_by: ['region'] };
      for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(analyze(model, input, host), { code });
      assert.deepEqual(observed.checks, [true, true]);
      assert.equal(runtime.health().snapshot_checks_reused, 0);
    })));
  }
});

test('result cache hits keep their fast path while different plans reuse validation', async () => {
  await withRuntime({ cache_bytes: 65536 }, async runtime => {
    const observed = record(async () => answer);
    const host = managed(runtime, observed.read);
    const changed = { ...count, filters: [{ dimension: 'status', op: 'eq', value: 'paid' }] };
    assert.deepEqual([
      (await analyze(model, count, host)).cache,
      (await analyze(model, count, host)).cache,
      (await analyze(model, changed, host)).cache,
      (await analyze(model, changed, host)).cache,
    ], ['miss', 'hit', 'miss', 'hit']);
    assert.deepEqual(observed.checks, [true, false]);
    assert.equal(runtime.health().snapshot_checks, 1);
    assert.equal(runtime.health().snapshot_checks_reused, 1);
  });
});

test('result cache keys include effective host constraints with identical bindings', async () => {
  await withFixture(direct, seed, path => withDirect(direct, path, read => withRuntime(
    { cache_bytes: 65536 }, async runtime => {
      function host(op) {
        const { constraints, ...grant } = permit(read, { reuse }).authorize();
        const inherited = [...constraints, { column: 'status', op, value: 'paid' }];
        return runtime.host({ authorize: () => Object.assign(Object.create({ constraints: inherited }), grant) });
      }
      const paid = host('eq');
      const outstanding = host('neq');
      const results = [];
      for (const caller of [paid, outstanding, paid, outstanding]) {
        const { rows, cache } = await analyze(model, count, caller);
        results.push([rows[0].orders, cache]);
      }
      assert.deepEqual(results, [['3', 'miss'], ['2', 'miss'], ['3', 'hit'], ['2', 'hit']]);
    })));
});

test('rejected output cannot publish a proof', async () => {
  await withRuntime({}, async runtime => {
    const observed = record(async () => answer);
    const tooSmall = { ...policy.budget, max_bytes: 1 };
    await assert.rejects(analyze(model, count, managed(runtime, observed.read, { budget: tooSmall })),
      { code: 'LIMIT_EXCEEDED' });
    const truncated = record(async () => [{ ...answer[0], output_rows: 2n }]);
    await assert.rejects(analyze(model, count, managed(runtime, truncated.read)), { code: 'INVALID_RESULT' });
    await analyze(model, count, managed(runtime, observed.read));
    await analyze(model, count, managed(runtime, observed.read));
    assert.deepEqual(observed.checks, [true, true, false]);
    assert.deepEqual(truncated.checks, [true]);
  });
});

test('cancellation and timeout prevent publication even if the owner returns healthy rows', async () => {
  for (const code of ['CANCELLED', 'TIMEOUT']) {
    await withRuntime({ max_queued: 1 }, async runtime => {
      const caller = new AbortController();
      const first = record(async (_sql, _bindings, signal) => {
        if (code === 'CANCELLED') caller.abort();
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        return answer;
      });
      const input = code === 'TIMEOUT' ? { ...count, budget: { ...count.budget, timeout_ms: 100 } } : count;
      await assert.rejects(analyze(model, input, managed(runtime, first.read, {}, caller.signal)), { code });
      assert.deepEqual(first.checks, [true]);
      const next = record(async () => answer);
      await analyze(model, count, managed(runtime, next.read));
      assert.deepEqual(next.checks, [true]);
    });
  }
});

test('clear, denial and incomplete snapshots retire existing and in-flight checks', async () => {
  for (const code of ['clear', 'ACCESS_DENIED', 'INCOMPLETE_SOURCE', 'INVALID_SOURCE']) {
    await withRuntime({ max_concurrent: 2 }, async runtime => {
      const ordinary = record(async () => answer);
      const regular = managed(runtime, ordinary.read);
      await analyze(model, count, regular);
      const entered = Promise.withResolvers();
      const finish = Promise.withResolvers();
      const old = managed(runtime, (_sql, _bindings) => {
        entered.resolve();
        return finish.promise;
      }, { constraints: [{ column: 'status', op: 'eq', value: 'paid' }] });
      const inFlight = analyze(model, count, old);
      try {
        await entered.promise;
        if (code === 'clear') runtime.clear();
        else {
          const grant = code === 'ACCESS_DENIED' ? null : permit(ordinary.read, {
            reuse,
            snapshot: code === 'INCOMPLETE_SOURCE' ? { ...policy.snapshot, complete: false }
              : { ...policy.snapshot, id: '' },
          }).authorize();
          await assert.rejects(analyze(model, count, runtime.host({ authorize: () => grant })), { code });
        }
      } finally {
        finish.resolve(answer);
        await inFlight;
      }
      await analyze(model, count, regular);
      const changed = managed(runtime, ordinary.read, { constraints: [{ column: 'status', op: 'eq', value: 'paid' }] });
      await analyze(model, count, changed);
      assert.deepEqual(ordinary.checks, [true, true, true], code);
    });
  }
});

test('a late old authorization cannot replace a newer proof', async () => {
  await withRuntime({ max_concurrent: 2 }, async runtime => {
    const observed = record(async () => answer);
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const old = runtime.host({
      async authorize() {
        entered.resolve();
        await finish.promise;
        return permit(observed.read, { reuse }).authorize();
      },
    });
    const current = managed(runtime, observed.read, { reuse: { ...reuse, data_revision: '2' } });
    const inFlight = analyze(model, count, old);
    try {
      await entered.promise;
      await analyze(model, count, current);
    } finally {
      finish.resolve();
      await inFlight;
    }
    await analyze(model, count, current);
    assert.deepEqual(observed.checks, [true, true, false]);
  });
});

test('an old owner read cannot restore its proof after a newer revision', async () => {
  await withRuntime({ max_concurrent: 2 }, async runtime => {
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const old = record(() => {
      entered.resolve();
      return finish.promise;
    });
    const current = record(async () => answer);
    const inFlight = analyze(model, count, managed(runtime, old.read));
    const latest = managed(runtime, current.read, { reuse: { ...reuse, data_revision: '2' } });
    try {
      await entered.promise;
      await analyze(model, count, latest);
    } finally {
      finish.resolve(answer);
      await inFlight;
    }
    await analyze(model, count, latest);
    // A fresh host grant may approve the historical revision again, after a new check.
    await analyze(model, count, managed(runtime, current.read));
    assert.deepEqual(old.checks, [true]);
    assert.deepEqual(current.checks, [true, false, true]);
  });
});

test('snapshot checks are bounded and least-recently-used checks are evicted', async () => {
  await withRuntime({}, async runtime => {
    const observed = record(async () => answer);
    const run = id => analyze(model, count, managed(runtime, observed.read, {
      reuse: { ...reuse, principal_id: String(id) },
    }));

    for (let id = 0; id < 256; id++) await run(id);
    await run(0);
    await run(256);
    await run(0);
    await run(1);
    assert.ok(observed.checks.slice(0, 256).every(Boolean));
    assert.deepEqual(observed.checks.slice(256), [false, true, false, true]);
    assert.equal(runtime.health().snapshot_check_entries, 256);
    runtime.clear();
    assert.equal(runtime.health().snapshot_check_entries, 0);
  });
});
