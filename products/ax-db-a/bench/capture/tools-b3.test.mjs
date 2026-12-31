// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { loadEngine, withDirect, withFixture } from '../../test/support/duckdb.mjs';
import { cases, policy, seedSql } from '../verified-fixtures.mjs';
import { runB3, withLegacy } from './tools-b3.mjs';

const diagnosis = cases.find(({ goal }) => goal.goal === 'diagnose_change' && goal.metric === 'orders');
const quality = cases.find(({ goal }) => goal.goal === 'profile_quality');
const anomaly = cases.find(({ goal }) => goal.goal === 'discover_anomaly');
const ratio = cases.find(({ goal, allow_ratio_contributions }) => goal.metric === 'unit_price' && allow_ratio_contributions);
const duplicate = cases.find(({ id }) => id === 'duplicate-grain');
const action = (tool, by, window) => ({ tool, by, ...(window && { window }) });
const aggregate = (window, by = []) => action('aggregate', by, window);

test('released B3 MCP reads only bounded aggregates on the frozen DuckDB source', { timeout: 10_000 }, async t => {
  const engine = loadEngine();
  await withLegacy(legacy => withFixture(engine, seedSql, file => withDirect(engine, file, async read => {
    let reads = 0;
    function run(entry, action, amendments) {
      const grant = { ...policy, ...entry.grant, allow_ratio_contributions: entry.allow_ratio_contributions };
      return runB3({ legacy, goal: entry.goal, grant, read(...args) { reads++; return read(...args); },
        ...amendments }, action);
    }
    const assertScoped = value => assert.doesNotMatch(JSON.stringify(value),
      /snapshot|verified-v1-|scenario|Excluded|workspace_id|\bSELECT\b/);

    await t.test('real aggregate, comparison and additive explain use exactly one, two and four SQL reads', async () => {
      const start = reads;
      const before = await run(diagnosis, aggregate('baseline'));
      const after = await run(diagnosis, aggregate('assessment'));
      assert.equal(reads - start, 2);
      const [older] = before.rows;
      const [newer] = after.rows;
      assert.deepEqual(Object.keys(older), ['orders']);
      assert.ok(BigInt(older.orders) > 0n && BigInt(newer.orders) > 0n);
      const compared = await run(diagnosis, action('compare', []));
      assert.equal(reads - start, 4);
      const change = BigInt(newer.orders) - BigInt(older.orders);
      assert.deepEqual(compared.rows.map(row => [row.metrics.orders.previous, row.metrics.orders.current,
        row.metrics.orders.difference]), [[older.orders, newer.orders, String(change)]]);
      const explained = await run(diagnosis, action('explain', ['region']));
      assert.equal(reads - start, 8);
      assert.deepEqual([explained.before_total, explained.after_total, explained.difference],
        [older.orders, newer.orders, String(change)]);
      assert.equal(explained.contributions.reduce((sum, row) => sum + BigInt(row.difference), 0n), change);
      assertScoped([before, after, compared, explained]);
      assert.deepEqual(await run(diagnosis, aggregate('baseline')), before);
      assert.equal(reads - start, 9);
      const by = diagnosis.goal.allowed_dimensions;
      assert.equal(by.length, 3);
      const detail = await run(diagnosis, aggregate('baseline', by));
      assert.ok(detail.rows.length);
      assert.deepEqual(Object.keys(detail.rows[0]), [...by, 'orders']);
      assertScoped(detail);
    });

    await t.test('profiles and time aggregates expose only requested grouped data', async () => {
      const start = reads;
      const { profile } = await run(quality, action('profile', ['region'], 'assessment'));
      assert.equal(reads - start, 1);
      assert.equal(profile.rows.reduce((sum, row) => sum + BigInt(row.frequency), 0n), BigInt(profile.row_count));
      const { rows } = await run(anomaly, aggregate('assessment', ['day']));
      assert.equal(reads - start, 2);
      assert.ok(rows.length);
      assert.ok(rows.every(row => Object.keys(row).length === 2 && row.day >= anomaly.goal.period.start &&
        row.day < anomaly.goal.period.end_exclusive && Object.hasOwn(row, anomaly.goal.metric)));
      assertScoped([profile, rows]);
    });

    await t.test('denied or malformed calls never start SQL and legacy duplicate validation still runs', async () => {
      const start = reads;
      for (const [entry, request, code] of [
        [diagnosis, action('profile', ['region'], 'assessment'), 'ACCESS_DENIED'],
        [quality, action('compare', []), 'ACCESS_DENIED'],
        [anomaly, action('explain', ['day']), 'ACCESS_DENIED'],
        [diagnosis, aggregate('baseline', ['day']), 'ACCESS_DENIED'],
        [diagnosis, aggregate('assessment', ['scenario']), 'ACCESS_DENIED'],
        [diagnosis, aggregate('assessment', ['region', 'region']), 'INVALID_REQUEST'],
        [diagnosis, { ...aggregate('baseline'), metrics: ['unit_price'] }, 'INVALID_REQUEST'],
        [diagnosis, aggregate('yesterday'), 'INVALID_REQUEST'],
      ]) await assert.rejects(run(entry, request), { code });
      const denied = { ...policy, ...diagnosis.grant, dimensions: ['day'] };
      await assert.rejects(run(diagnosis, aggregate('baseline', ['region']), { grant: denied }),
        { code: 'ACCESS_DENIED' });
      await assert.rejects(run(quality, action('profile', ['region'], 'baseline'), {
        grant: { ...policy, ...quality.grant, profiles: [] },
      }), { code: 'ACCESS_DENIED' });
      await assert.rejects(run(ratio, action('explain', ['region'])), { code: 'UNSUPPORTED_METRIC' });
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(run(diagnosis, aggregate('baseline'), { signal: controller.signal }), { code: 'CANCELLED' });
      assert.equal(reads, start);
      await assert.rejects(run(duplicate, aggregate('baseline')), { code: 'INVALID_GRAIN' });
      assert.equal(reads - start, 1);
    });

    await t.test('cancellation reaches the legacy MCP call and its owner signal', async () => {
      const controller = new AbortController();
      const started = Promise.withResolvers();
      const pending = run(diagnosis, aggregate('baseline'), {
        signal: controller.signal,
        read(_sql, _bindings, signal) {
          started.resolve(signal);
          return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        },
      });
      const ownerSignal = await started.promise;
      controller.abort();
      await assert.rejects(pending, { code: 'CANCELLED' });
      assert.equal(ownerSignal.aborted, true);
    });
  })));
});
