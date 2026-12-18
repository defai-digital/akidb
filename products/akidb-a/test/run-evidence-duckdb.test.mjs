// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeRuns, analyzeRunsWithEvidence, createAnalyticsRuntime } from 'akidb-a';
import { preflightPlatformSources } from '../examples/platform-freshness.mjs';
import { loadEngine, withDirect, withFixture } from './support/duckdb.mjs';
import { document, expectedRows, input, makeHost, maxGapMs, nonmembers, passages, reference,
  retrieval, seed, snapshot } from './support/run-evidence.mjs';

const engine = loadEngine();
const withRuns = run => withFixture(engine, seed, file => withDirect(engine, file, run));
const facts = { snapshot_id: snapshot.id, observed_at: snapshot.observed_at,
  cutoff_revision: snapshot.cutoff_revision, complete: true };

function assertFrozen(value) {
  if (value === null || typeof value !== 'object') return;
  assert.ok(Object.isFrozen(value));
  for (const child of Object.values(value)) assertFrozen(child);
}

test('bind verified one-to-many references to the whole authorized chart without multiplying runs', async () => {
  await withRuns(async read => {
    const original = input();
    const untouched = structuredClone(original);
    const { host, calls } = makeHost(read, { chart: { run_partitions: 3 } });
    const result = await analyzeRunsWithEvidence(original, host);
    assert.deepEqual(Object.keys(result).sort(), ['chart', 'evidence', 'manifest']);
    assert.deepEqual(result.chart.rows, expectedRows);
    assert.deepEqual(result.chart.evidence, []);
    assert.equal(result.chart.source.snapshot_id, snapshot.id);
    assert.equal(result.chart.source.cutoff_revision, '9007199254740993');
    assert.equal(result.chart.run_partitions, 3);
    const { query_fingerprint, result_fingerprint, ...scope } = result.manifest;
    assert.match(query_fingerprint, /^[a-f0-9]{64}$/);
    assert.match(result_fingerprint, /^[a-f0-9]{64}$/);
    assert.deepEqual(scope, { version: 1, join_key: 'run_id', cardinality: 'one_to_many',
      fact_snapshot_id: snapshot.id, cutoff_revision: String(snapshot.cutoff_revision), max_gap_ms: maxGapMs,
      common_cutoff: false });
    assert.deepEqual(result.evidence, { common_cutoff: false, gap_ns: '5000000000',
      observations: [
        { source: 'facts', version: 1, snapshot_id: snapshot.id, observed_at: snapshot.observed_at, complete: true },
        { source: 'retrieval', version: 1, ...retrieval },
      ], references: original.evidence.references });
    assert.deepEqual(original, untouched);
    assertFrozen(result);
    const serialized = JSON.stringify(result);
    for (const text of [...passages, 'Unpublished footer', 'Private document', 'workspace_id', 'run-foreign']) {
      assert.ok(!serialized.includes(text), `${text} leaked into the result`);
    }
    assert.ok(calls.chart.some(({ operation, plan }) => operation === 'analyze' &&
      plan.period.start === original.request.period.start && plan.period.end_exclusive === original.request.period.end_exclusive));
    assert.deepEqual(calls.evidence, [original.evidence]);
    assert.deepEqual(calls.resolutions, original.evidence.references);
    assert.ok(calls.reads.some(({ bindings }) => bindings.includes(snapshot.cutoff_revision)));

    const independent = await analyzeRuns(original.request, makeHost(read, { chart: { run_partitions: 3 } }).host);
    assert.deepEqual(result.chart.rows, independent.rows);
    assert.deepEqual(result.chart.source, independent.source);
    assert.deepEqual(result.chart.schema, independent.schema);
    const repeat = await analyzeRunsWithEvidence(original, host);
    assert.notEqual(repeat.chart.query_id, result.chart.query_id);
    assert.equal(repeat.manifest.query_fingerprint, query_fingerprint);
    assert.equal(repeat.manifest.result_fingerprint, result_fingerprint);

    const other = await analyzeRunsWithEvidence(input([reference('run-start')]), host);
    assert.deepEqual(other.chart.rows, result.chart.rows);
    assert.notEqual(other.manifest.result_fingerprint, result_fingerprint);
  });
});

test('the combined call rejects a separate evidence deadline', async () => {
  await withRuns(async read => {
    const { host } = makeHost(read);
    const request = input();
    await assert.rejects(analyzeRunsWithEvidence(
      { ...request, evidence: { ...request.evidence, timeout_ms: 1000 } }, host), { code: 'INVALID_REQUEST' });
  });
});

test('require case-sensitive membership of the latest visible, terminal in-period run', async () => {
  await withRuns(async read => {
    for (const run of nonmembers) {
      const { host } = makeHost(read);
      await assert.rejects(analyzeRunsWithEvidence(input([reference(run)]), host), { code: 'ACCESS_DENIED' }, run);
    }
    const { host } = makeHost(read, { chart: { run_partitions: 4 } });
    await assert.rejects(analyzeRunsWithEvidence(input([reference(), reference('run-moved')]), host), { code: 'ACCESS_DENIED' });
    const valid = await analyzeRunsWithEvidence(input([reference('run-start'), reference()]), host);
    assert.deepEqual(valid.chart.rows, expectedRows);
    assert.deepEqual(valid.evidence.references.map(ref => ref.run_id), ['run-start', 'run-end']);
  });
});

test('reauthorize both sources, reject workspace mismatches and withhold results after document revocation', async () => {
  await withRuns(async read => {
    const other = makeHost(read, { evidence: { workspace_id: 'CEDAR' } });
    await assert.rejects(analyzeRunsWithEvidence(input(), other.host), { code: 'ACCESS_DENIED' });
    assert.deepEqual(other.calls.resolutions, []);

    const unauthorizedChart = makeHost(read, { authorize: () => null });
    await assert.rejects(analyzeRunsWithEvidence(input(), unauthorizedChart.host), { code: 'ACCESS_DENIED' });
    assert.deepEqual(unauthorizedChart.calls.reads, []);
    assert.deepEqual(unauthorizedChart.calls.resolutions, []);
    const unauthorizedEvidence = makeHost(read, { authorizeEvidence: () => null });
    await assert.rejects(analyzeRunsWithEvidence(input(), unauthorizedEvidence.host), { code: 'ACCESS_DENIED' });
    assert.deepEqual(unauthorizedEvidence.calls.resolutions, []);

    let revoked = false;
    const { host, calls } = makeHost(read, { resolve(ref, _signal, recorded) {
      return revoked && ref.chunk_id === 'chunk-2' ? null : { reference: recorded, document };
    } });
    const sameRequest = input();
    const earlier = await analyzeRunsWithEvidence(sameRequest, host);
    assert.equal(earlier.evidence.references.length, 2);
    revoked = true;
    await assert.rejects(analyzeRunsWithEvidence(sameRequest, host), { code: 'ACCESS_DENIED' });
    assert.equal(calls.evidence.length, 2);
    assert.ok(calls.chart.length >= 2);
    assert.deepEqual(calls.resolutions.map(ref => ref.chunk_id), ['chunk-1', 'chunk-2', 'chunk-1', 'chunk-2']);
    assert.equal(earlier.evidence.references.length, 2);
  });
});

test('reject a fact snapshot identity, observation time or bigint cutoff that differs from the chart grant', async () => {
  await withRuns(async read => {
    for (const change of [{ snapshot_id: 'another-snapshot' }, { observed_at: '2026-12-01T01:00:00.000000001Z' },
      { cutoff_revision: snapshot.cutoff_revision - 1n }, { cutoff_revision: String(snapshot.cutoff_revision) },
      { cutoff_revision: undefined }]) {
      const { host, calls } = makeHost(read, { evidence: { facts: { ...facts, ...change } } });
      await assert.rejects(analyzeRunsWithEvidence(input(), host), { code: 'INVALID_SOURCE' });
      assert.deepEqual(calls.resolutions, []);
    }
    const { host, calls } = makeHost(read);
    const mismatch = input();
    mismatch.evidence.fact_snapshot_id = 'foreign-facts';
    await assert.rejects(analyzeRunsWithEvidence(mismatch, host), { code: 'INVALID_SOURCE' });
    assert.deepEqual(calls.resolutions, []);
  });
});

test('enforce the trusted absolute observation gap at nanosecond precision in both directions', async () => {
  await withRuns(async read => {
    for (const [observed_at, gap_ns] of [['2026-12-01T00:59:55Z', '-5000000000'], ['2026-12-01T01:00:05Z', '5000000000']]) {
      const { host } = makeHost(read, { evidence: { retrieval: { ...retrieval, observed_at } } });
      assert.equal((await analyzeRunsWithEvidence(input(), host)).evidence.gap_ns, gap_ns);
    }
    for (const observed_at of ['2026-12-01T00:59:54.999999999Z', '2026-12-01T01:00:05.000000001Z']) {
      const { host, calls } = makeHost(read, { evidence: { retrieval: { ...retrieval, observed_at } } });
      await assert.rejects(analyzeRunsWithEvidence(input(), host), { code: 'INVALID_SOURCE' });
      assert.deepEqual(calls.resolutions, []);
    }
    const { host, calls } = makeHost(read);
    delete host.max_gap_ms;
    await assert.rejects(analyzeRunsWithEvidence(input(), host), { code: 'ACCESS_DENIED' });
    assert.deepEqual(calls.resolutions, []);
    assert.deepEqual(calls.reads, []);
  });
});

test('platform preflight checks authorized coverage and age before reading a joined report', async () => {
  await withRuns(async read => {
    const original = input();
    const { host, calls } = makeHost(read);
    const coverage = { ...original.request.period };
    const historical = { period: original.request.period, coverage, facts, retrieval,
      as_of: '2026-12-01T01:00:10Z', max_age_ms: 10_000 };
    async function report(overrides) {
      preflightPlatformSources({ ...historical, ...overrides });
      return analyzeRunsWithEvidence(original, host);
    }
    for (const invalid of [
      { coverage: undefined },
      { coverage: { ...coverage, start: '2026-11-02' } },
      { coverage: { ...coverage, end_exclusive: '2026-11-30' } },
      { coverage: { ...coverage, timezone: 'Asia/Tokyo' } },
      { coverage: { ...coverage, start: '2026-02-30' } },
      { retrieval: { ...retrieval, observed_at: '2026-12-01T00:59:59.999999999Z' } },
      { facts: { ...facts, observed_at: '2026-12-01T01:00:10.000000001Z' } },
      { as_of: '2026-12-01T01:00:16Z' },
      { as_of: '2026-12-01T01:00:10.000000001Z' },
      { as_of: '2026-12-01T01:00:04.999999999Z' },
    ]) {
      await assert.rejects(report(invalid), { code: 'INVALID_SOURCE' });
    }
    assert.deepEqual(calls, { chart: [], evidence: [], reads: [], resolutions: [] });

    // Both immutable source observations are admissible at the historical
    // reference time, and the oldest one is exactly at the age limit.
    assert.deepEqual(preflightPlatformSources(historical), {
      as_of: historical.as_of, max_age_ms: 10_000, coverage,
      facts_age_ns: '10000000000', retrieval_age_ns: '5000000000',
    });
    const result = await report();
    assert.deepEqual(result.chart.rows, expectedRows);
    assert.equal(result.evidence.gap_ns, '5000000000');
    assert.equal(result.manifest.common_cutoff, false);
  });
});

test('require the recorded reference, whole document digest and exact UTF-8 byte slice', async () => {
  await withRuns(async read => {
    const changedBytes = makeHost(read, { resolve(_ref, _signal, recorded) {
      return { reference: recorded, document: Buffer.concat([document, Buffer.from('\nchanged suffix')]) };
    } });
    await assert.rejects(analyzeRunsWithEvidence(input(), changedBytes.host), { code: 'INVALID_SOURCE' });

    const changedReference = makeHost(read, { resolve(_ref, _signal, recorded) {
      return { reference: { ...recorded, end_offset: recorded.end_offset + 1 }, document };
    } });
    await assert.rejects(analyzeRunsWithEvidence(input(), changedReference.host), { code: 'INVALID_SOURCE' });

    const wrongSlice = makeHost(read, { resolve(ref) { return { reference: ref, document }; } });
    const utf16Offset = document.toString('utf8').indexOf(passages[0]);
    const valid = reference();
    assert.ok(utf16Offset < valid.start_offset);
    const invalid = { ...valid, start_offset: utf16Offset, end_offset: utf16Offset + passages[0].length };
    await assert.rejects(analyzeRunsWithEvidence(input([invalid]), wrongSlice.host), { code: 'INVALID_SOURCE' });
  });
});

test('cancellation during hanging evidence resolution rejects promptly and aborts owner signal', { timeout: 5000 }, async () => {
  await withRuns(async read => {
    const controller = new AbortController();
    const hanging = Promise.withResolvers();
    let ownerSignal;

    const { host } = makeHost(read, {
      resolve(_ref, signal) {
        ownerSignal = signal;
        controller.abort(new Error('cancelled by test'));
        return hanging.promise;
      },
    });
    host.signal = controller.signal;

    const pending = analyzeRunsWithEvidence(input(), host);
    await assert.rejects(pending, { code: 'CANCELLED' });

    assert.ok(ownerSignal, 'evidence owner signal should be observed');
    assert.equal(ownerSignal.aborted, true);
  });
});

test('never-resolving evidence authorization times out', { timeout: 5000 }, async () => {
  await withRuns(async read => {
    const data = input();
    data.request.budget.timeout_ms = 250;

    const { host } = makeHost(read);
    let authorizationStarted = false;
    host.authorizeEvidence = () => {
      authorizationStarted = true;
      return Promise.withResolvers().promise;
    };

    await assert.rejects(analyzeRunsWithEvidence(data, host), { code: 'TIMEOUT' });
    assert.equal(authorizationStarted, true);
  });
});

test('reject oversized deadlines before either grant and consume late grant failures after cancellation', async () => {
  const { host, calls } = makeHost(async () => []);
  const excessive = input();
  excessive.request.budget.timeout_ms = 2 ** 31;
  await assert.rejects(analyzeRunsWithEvidence(excessive, host), { code: 'LIMIT_EXCEEDED' });
  assert.equal(calls.chart.length + calls.evidence.length, 0);
  for (const name of ['authorize', 'authorizeEvidence']) {
    const entered = Promise.withResolvers();
    const delayed = Promise.withResolvers();
    const stop = new AbortController();
    const pending = analyzeRunsWithEvidence(input(), { ...host, signal: stop.signal,
      [name]() { entered.resolve(); return delayed.promise; },
    });
    await entered.promise;
    stop.abort();
    await assert.rejects(pending, { code: 'CANCELLED' });
    delayed.reject(new Error('late owner failure'));
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(calls.reads.length, 0);
});

test('empty rollup partitions keep a zero grand total and never authorize a citation', async () => {
  await withRuns(async read => {
    const empty = input();
    empty.request.period = { start: '2000-01-01', end_exclusive: '2000-02-01', timezone: 'UTC' };
    const { host, calls } = makeHost(read, { chart: { run_partitions: 3 } });
    const result = await analyzeRuns(empty.request, host);
    assert.deepEqual(result.rows, [{ model_id: null, grouping_id: '1', run_count: '0', success_rate: null }]);
    await assert.rejects(analyzeRunsWithEvidence(empty, host), { code: 'ACCESS_DENIED' });
    assert.equal(calls.resolutions.length, 0);
  });
});

test('apply max_bytes to the combined response and leave the chart-only limit intact', async () => {
  await withRuns(async read => {
    const value = input();
    const { host } = makeHost(read, { chart: { budget: { ...value.request.budget, max_bytes: 1600 } } });
    const chart = await analyzeRuns(value.request, host);
    assert.ok(Buffer.byteLength(JSON.stringify(chart)) <= 1600);
    await assert.rejects(analyzeRunsWithEvidence(value, host), { code: 'LIMIT_EXCEEDED' });
  });
});

test('capture the plan, freshness bound and references before asynchronous authorization', async () => {
  await withRuns(async read => {
    const original = input();
    const { host } = makeHost(read);
    const pending = analyzeRunsWithEvidence(original, host);
    original.request.period.start = '2026-11-15';
    original.evidence.references[0].run_id = 'absent';
    original.evidence.references.pop();
    original.evidence.fact_snapshot_id = 'other';
    host.max_gap_ms = 1;
    const result = await pending;
    assert.deepEqual(result.chart.plan.period, input().request.period);
    assert.deepEqual(result.evidence.references, input().evidence.references);
    assert.equal(result.manifest.max_gap_ms, maxGapMs);
  });
});

test('bypass cached chart reads and release admission when evidence resolution is cancelled', async () => {
  await withRuns(async read => {
    const runtime = createAnalyticsRuntime({ max_concurrent: 1, max_queued: 1, cache_bytes: 65_536 });
    const chart = { reuse: { principal_id: 'one', policy_version: '1', source_version: 'one', data_revision: '1' } };
    const resolveStarted = Promise.withResolvers();
    const stop = new AbortController();
    try {
      const waiting = makeHost(read, { chart, resolve() {
        resolveStarted.resolve();
        return new Promise(() => {});
      } });
      waiting.host.signal = stop.signal;
      const work = analyzeRunsWithEvidence(input(), runtime.host(waiting.host));
      await resolveStarted.promise;
      const { host, calls } = makeHost(read, { chart });
      const owner = runtime.host(host);
      const following = analyzeRunsWithEvidence(input(), owner);
      assert.equal(runtime.health().queued, 1);
      stop.abort();
      await assert.rejects(work, { code: 'CANCELLED' });
      assert.equal((await following).chart.cache, 'disabled');
      const fresh = await analyzeRunsWithEvidence(input(), owner);
      assert.equal(fresh.chart.cache, 'disabled');
      assert.equal(calls.evidence.length, 2);
      assert.equal(calls.reads.length, 2);
      assert.equal(calls.resolutions.length, 4);
      assert.equal(runtime.health().cache_entries, 0);
      assert.equal(runtime.health().hits, 0);
    } finally {
      stop.abort();
      await runtime.close();
    }
  });
});

test('deny invalid membership before document resolution and reject contradictory counts', async () => {
  await withRuns(async read => {
    const { host, calls } = makeHost(read);
    await assert.rejects(analyzeRunsWithEvidence(input([reference('absent')]), host), { code: 'ACCESS_DENIED' });
    assert.equal(calls.resolutions.length, 0);
    // Even an empty partition must have the LEFT JOIN's integrity row.
    const empty = makeHost(async () => [], { chart: { run_partitions: 3 } });
    await assert.rejects(analyzeRunsWithEvidence(input(), empty.host), { code: 'INVALID_RESULT' });
    assert.equal(empty.calls.resolutions.length, 0);
    for (const invalid of [undefined, 1, -1n, 2n, 0n]) {
      const modified = makeHost(async (...args) => {
        const rows = await read(...args);
        rows[1].cited_runs = invalid;
        return rows;
      });
      await assert.rejects(analyzeRunsWithEvidence(input(), modified.host), { code: 'INVALID_RESULT' });
      assert.equal(modified.calls.resolutions.length, 0);
    }
  });
});

test('reject null run identifiers in the visible history even with hash partitioning', async () => {
  const invalid = seed + "INSERT INTO agent_runs VALUES ('cedar', NULL, 1, 'ops', 'A', '2026-11-20', 'succeeded');";
  await withFixture(engine, invalid, file => withDirect(engine, file, async read => {
    for (const run_partitions of [1, 3, 4]) {
      const { host, calls } = makeHost(read, { chart: { run_partitions } });
      await assert.rejects(analyzeRunsWithEvidence(input(), host), { code: 'INVALID_SOURCE' });
      assert.equal(calls.resolutions.length, 0);
    }
  }));
});

test('managed hosts preserve their private evidence policy and receiver', async () => {
  await withRuns(async read => {
    const runtime = createAnalyticsRuntime({ max_concurrent: 1 });
    class Owner {
      #policy = makeHost(read).host;
      get max_gap_ms() { return this.#policy.max_gap_ms; }
      authorize(...args) { return this.#policy.authorize(...args); }
      authorizeEvidence(...args) { return this.#policy.authorizeEvidence(...args); }
    }
    try {
      const record = await analyzeRunsWithEvidence(input(), runtime.host(new Owner()));
      assert.deepEqual(record.chart.rows, expectedRows);
    } finally {
      await runtime.close();
    }
  });
});
