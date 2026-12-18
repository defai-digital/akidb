// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { test } from 'node:test';
import { AnalysisError } from '../src/contract.mjs';
import { verifyRunEvidence } from 'akidb-a';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const text = 'prefix αβγ — café 証拠 📄\ntail';
const chunkText = 'café 証拠 📄';
const bytes = new Uint8Array(Buffer.from(text, 'utf8'));
const sliceStart = Buffer.from(bytes).indexOf(Buffer.from(chunkText, 'utf8'));
const sliceEnd = sliceStart + Buffer.byteLength(chunkText, 'utf8');
const version = digest(bytes);
const chunkHash = digest(bytes.subarray(sliceStart, sliceEnd));

const facts = {
  snapshot_id: 'facts-v1', observed_at: '2026-12-01T01:00:00Z', complete: true,
};
const retrieval = { snapshot_id: 'docs-v1', observed_at: '2026-12-01T01:00:05Z' };

function reference(overrides = {}) {
  return {
    run_id: 'run-1', document_id: 'doc-1', document_version: version, chunk_id: 'chunk-1',
    start_offset: sliceStart, end_offset: sliceEnd, content_hash: chunkHash, ...overrides,
  };
}

function inputWith(references = [reference()], extra = {}) {
  return { fact_snapshot_id: 'facts-v1', references, ...extra };
}

function makeHost(options = {}) {
  const state = { authorizations: 0, resolutions: 0 };
  const grantOverrides = options.grant ?? {};
  const document = options.document ?? bytes;
  const defaultResolve = (ref, signal, current) => options.resolve
    ? options.resolve(ref, signal, current)
    : { reference: { ...ref }, document };
  const host = {
    async authorize(request, signal) {
      state.authorizations++;
      if (options.authorize) return options.authorize(request, signal, state);
      return {
        workspace_id: 'cedar',
        facts: { ...facts },
        retrieval: { ...retrieval },
        ...grantOverrides,
        resolve: 'resolve' in grantOverrides
          ? (typeof grantOverrides.resolve === 'function'
            ? async (ref, inner, current) => {
              state.resolutions++;
              return grantOverrides.resolve(ref, inner, current);
            }
            : grantOverrides.resolve)
          : async (ref, inner, current) => {
            state.resolutions++;
            return defaultResolve(ref, inner, current);
          },
      };
    },
  };
  if ('signal' in options) host.signal = options.signal;
  return { host, state };
}

async function rejectsWith(input, host, code) {
  await assert.rejects(verifyRunEvidence(input, host), error =>
    error instanceof AnalysisError && error.code === code &&
    error.message === code && error.cause === undefined);
}

test('verifies unicode byte ranges and returns only public references and separate observations', async () => {
  assert.notEqual(sliceStart, text.indexOf(chunkText));
  assert.ok(sliceStart > text.indexOf(chunkText));

  const first = reference();
  const second = reference({
    run_id: 'run-2', chunk_id: 'chunk-2', start_offset: 0, end_offset: 6,
    content_hash: digest(bytes.subarray(0, 6)),
  });
  const input = inputWith([first, second]);
  const original = structuredClone(input);
  const { host, state } = makeHost();
  const result = await verifyRunEvidence(input, host);

  assert.deepEqual(result, {
    common_cutoff: false, gap_ns: '5000000000',
    observations: [
      {
        source: 'facts', version: 1, snapshot_id: 'facts-v1',
        observed_at: '2026-12-01T01:00:00Z', complete: true,
      },
      {
        source: 'retrieval', version: 1, snapshot_id: 'docs-v1',
        observed_at: '2026-12-01T01:00:05Z',
      },
    ],
    references: [first, second],
  });
  assert.deepEqual(input, original);
  assert.deepEqual(state, { authorizations: 1, resolutions: 2 });
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(chunkText), false);
  assert.equal(serialized.includes('cedar'), false);

  const versioned = makeHost({
    grant: {
      facts: { ...facts, version: 2 },
      retrieval: { ...retrieval, version: 3 },
    },
  });
  const versionedResult = await verifyRunEvidence(inputWith([first]), versioned.host);
  assert.deepEqual(versionedResult.observations.map(o => o.version), [2, 3]);
});

test('rejects malformed input before calling the host', async () => {
  const base = inputWith();
  const ref = reference();
  const sparse = [ref];
  sparse.length = 2;
  const withExtraProperty = [ref];
  withExtraProperty.extra = 'secret';
  const getter = { ...ref };
  Object.defineProperty(getter, 'run_id', {
    enumerable: true,
    get() { return 'run-1'; },
  });
  const { host, state } = makeHost();

  const bad = [
    [null, 'INVALID_REQUEST'],
    [[], 'INVALID_REQUEST'],
    [{ references: [ref] }, 'INVALID_REQUEST'],
    [{ fact_snapshot_id: 'facts-v1' }, 'INVALID_REQUEST'],
    [{ ...base, fact_snapshot_id: '' }, 'INVALID_REQUEST'],
    [{ ...base, fact_snapshot_id: 'bad\0id' }, 'INVALID_REQUEST'],
    [{ ...base, fact_snapshot_id: '\ud800' }, 'INVALID_REQUEST'],
    [{ ...base, fact_snapshot_id: 7 }, 'INVALID_REQUEST'],
    [{ ...base, workspace_id: 'cedar' }, 'INVALID_REQUEST'],
    [{ ...base, text: 'secret' }, 'INVALID_REQUEST'],
    [{ ...base, references: null }, 'INVALID_REQUEST'],
    [{ ...base, references: 'doc' }, 'INVALID_REQUEST'],
    [{ ...base, references: sparse }, 'INVALID_REQUEST'],
    [{ ...base, references: withExtraProperty }, 'INVALID_REQUEST'],
    [{ ...base, references: [ref, ref] }, 'INVALID_REQUEST'],
    [{ ...base, references: [ref, { ...ref, content_hash: digest(Buffer.from('other')) }] }, 'INVALID_REQUEST'],
    [{ ...base, references: [null] }, 'INVALID_REQUEST'],
    [{ ...base, references: [{}] }, 'INVALID_REQUEST'],
    [{ ...base, references: [{ ...ref, text: 'secret' }] }, 'INVALID_REQUEST'],
    [{ ...base, references: [getter] }, 'INVALID_REQUEST'],
    [{ ...base, references: [{ ...ref, run_id: '' }] }, 'INVALID_REQUEST'],
    [{ ...base, references: [{ ...ref, run_id: 'bad\0id' }] }, 'INVALID_REQUEST'],
    [{ ...base, references: [{ ...ref, document_id: '\ud800' }] }, 'INVALID_REQUEST'],
    [{ ...base, references: [{ ...ref, chunk_id: 1 }] }, 'INVALID_REQUEST'],
    [{ ...base, references: [{ ...ref, content_hash: ref.content_hash.toUpperCase() }] }, 'INVALID_REQUEST'],
    [{ ...base, references: [{ ...ref, content_hash: 'abc' }] }, 'INVALID_REQUEST'],
    [{ ...base, references: [{ ...ref, document_version: 'g'.repeat(64) }] }, 'INVALID_REQUEST'],
    [{ ...base, references: [{ ...ref, document_version: 7 }] }, 'INVALID_REQUEST'],
    ...[-1, 1.5, '0', null, NaN].map(start_offset => [
      { ...base, references: [{ ...ref, start_offset }] }, 'INVALID_REQUEST',
    ]),
    ...[-1, 1.5, '5', null, NaN].map(end_offset => [
      { ...base, references: [{ ...ref, end_offset }] }, 'INVALID_REQUEST',
    ]),
    [{ ...base, references: [{ ...ref, start_offset: ref.end_offset }] }, 'INVALID_REQUEST'],
    [{ ...base, references: [reference({ start_offset: 10, end_offset: 5 })] }, 'INVALID_REQUEST'],
    [{ ...base, references: [reference({ start_offset: 0, end_offset: 262_145 })] }, 'LIMIT_EXCEEDED'],
    [{
      ...base,
      references: Array.from({ length: 33 }, (_, i) => reference({ chunk_id: `chunk-${i}` })),
    }, 'LIMIT_EXCEEDED'],
  ];

  for (const [input, code] of bad) {
    await rejectsWith(input, host, code);
    assert.equal(state.authorizations, 0);
  }
  await rejectsWith(base, null, 'ACCESS_DENIED');
  await rejectsWith(base, {}, 'ACCESS_DENIED');
  assert.equal(state.authorizations, 0);
  await assert.rejects(verifyRunEvidence({ ...base, text: 'secret-value' }, host), error =>
    error instanceof AnalysisError && !error.message.includes('secret-value') &&
    error.cause === undefined);
});

test('explicitly rejects requests for a shared cutoff', async () => {
  const { host, state } = makeHost();
  for (const extra of [
    { common_cutoff: true }, { common_cutoff: null }, { common_cutoff: 0 },
    { shared_cutoff: true }, { require_common_cutoff: true },
  ]) {
    await rejectsWith(inputWith(undefined, extra), host, 'INVALID_REQUEST');
  }
  assert.equal(state.authorizations, 0);
  const result = await verifyRunEvidence(
    inputWith(undefined, { common_cutoff: false }), host);
  assert.equal(result.common_cutoff, false);
  assert.equal(state.authorizations, 1);
});

test('accepts a slice of exactly 256 KiB and rejects a larger slice', async () => {
  const big = new Uint8Array(262_144).fill(0x61);
  const full = digest(big);
  const bigRef = reference({
    document_version: full, start_offset: 0, end_offset: big.length, content_hash: full,
  });
  const { host, state } = makeHost({ document: big });
  const result = await verifyRunEvidence(inputWith([bigRef]), host);
  assert.deepEqual(result.references, [bigRef]);
  assert.deepEqual(result.observations.map(o => o.version), [1, 1]);
  await rejectsWith(inputWith([{ ...bigRef, end_offset: big.length + 1 }]), host, 'LIMIT_EXCEEDED');
  assert.equal(state.authorizations, 1);
});

test('reauthorizes every call, binds the workspace and denies revocation without partial evidence', async () => {
  const input = inputWith();
  let calls = 0;
  const host = {
    async authorize(request) {
      calls++;
      assert.ok(Object.isFrozen(request));
      assert.ok(Object.isFrozen(request.references));
      assert.ok(Object.isFrozen(request.references[0]));
      if (calls === 2) return null;
      return {
        workspace_id: 'cedar', facts, retrieval,
        async resolve(ref) { return { reference: { ...ref }, document: bytes }; },
      };
    },
  };
  const first = await verifyRunEvidence(input, host);
  assert.deepEqual(first.references, [reference()]);
  await rejectsWith(input, host, 'ACCESS_DENIED');
  assert.equal(calls, 2);

  for (const workspace_id of [undefined, null, '', 'a\0b', '\ud800', 1]) {
    const { host: bad } = makeHost({ grant: { workspace_id } });
    await rejectsWith(input, bad, 'ACCESS_DENIED');
  }

  const two = inputWith([
    reference(), reference({ run_id: 'run-2', chunk_id: 'chunk-2' }),
  ]);
  let resolved = 0;
  const { host: partialHost } = makeHost({
    grant: {
      resolve(ref) {
        resolved++;
        return resolved === 2 ? null : { reference: { ...ref }, document: bytes };
      },
    },
  });
  await rejectsWith(two, partialHost, 'ACCESS_DENIED');
  assert.equal(resolved, 2);
});

test('denies missing authorization, incomplete facts and malformed source observations', async () => {
  const input = inputWith();
  for (const value of [null, undefined]) {
    const { host } = makeHost({ resolve: () => value });
    await rejectsWith(input, host, 'ACCESS_DENIED');
  }
  const { host: throwing } = makeHost({
    grant: { resolve() { throw new Error('private credential'); } },
  });
  await assert.rejects(verifyRunEvidence(input, throwing), error =>
    error instanceof AnalysisError && error.code === 'ACCESS_DENIED' &&
    error.message === 'ACCESS_DENIED' && error.cause === undefined &&
    !error.message.includes('credential'));

  const cases = [
    [{ authorize: () => ({ get workspace_id() { throw new Error('secret grant'); } }) }, 'INVALID_SOURCE'],
    [{ resolve: () => new Proxy({}, {
      getPrototypeOf() { throw new Error('secret document'); },
    }) }, 'INVALID_SOURCE'],
    [{ authorize: () => null }, 'ACCESS_DENIED'],
    [{ authorize: () => { throw new Error('token=secret'); } }, 'ACCESS_DENIED'],
    [{ grant: { resolve: undefined } }, 'ACCESS_DENIED'],
    [{ grant: { facts: undefined } }, 'INCOMPLETE_SOURCE'],
    [{ grant: { facts: { ...facts, complete: false } } }, 'INCOMPLETE_SOURCE'],
    [{ grant: { facts: { ...facts, complete: 'true' } } }, 'INCOMPLETE_SOURCE'],
    [{ grant: { facts: { ...facts, snapshot_id: 'other' } } }, 'ACCESS_DENIED'],
    [{ grant: { facts: { ...facts, snapshot_id: '' } } }, 'INVALID_SOURCE'],
    [{ grant: { facts: { ...facts, observed_at: '2026-12-01 01:00:00' } } }, 'INVALID_SOURCE'],
    [{ grant: { facts: { ...facts, observed_at: '2026-02-29T00:00:00Z' } } }, 'INVALID_SOURCE'],
    [{ grant: { facts: { ...facts, version: 0 } } }, 'INVALID_SOURCE'],
    [{ grant: { facts: { ...facts, version: 1.5 } } }, 'INVALID_SOURCE'],
    [{ grant: { retrieval: undefined } }, 'INVALID_SOURCE'],
    [{ grant: { retrieval: { ...retrieval, snapshot_id: '' } } }, 'INVALID_SOURCE'],
    [{ grant: { retrieval: { ...retrieval, observed_at: '2026-12-01T01:00:00+00:00' } } }, 'INVALID_SOURCE'],
    [{ grant: { retrieval: { ...retrieval, version: -1 } } }, 'INVALID_SOURCE'],
  ];
  for (const [options, code] of cases) {
    const { host } = makeHost(options);
    await assert.rejects(verifyRunEvidence(input, host), error =>
      error instanceof AnalysisError && error.code === code &&
      error.message === code && error.cause === undefined &&
      !error.message.includes('secret'));
  }
});

test('requires strict equality with the recorded reference and rejects tampered results', async () => {
  const ref = reference();
  const input = inputWith([ref]);
  const missingRun = { ...ref };
  delete missingRun.run_id;
  const getter = { ...ref };
  Object.defineProperty(getter, 'chunk_id', {
    enumerable: true,
    get() { throw new Error('secret-getter'); },
  });
  const variants = [
    null, 42, 'reference', missingRun,
    { ...ref, run_id: 'run-2' },
    { ...ref, document_id: 'doc-2' },
    { ...ref, document_version: digest(Buffer.from('changed')) },
    { ...ref, chunk_id: 'chunk-2' },
    { ...ref, start_offset: ref.start_offset + 1 },
    { ...ref, end_offset: ref.end_offset - 1 },
    { ...ref, content_hash: digest(Buffer.from('other')) },
    { ...ref, extra: 'secret' },
    getter,
  ];
  for (const recorded of variants) {
    const { host } = makeHost({ resolve: () => ({ reference: recorded, document: bytes }) });
    await rejectsWith(input, host, 'INVALID_SOURCE');
  }

  const results = [
    { reference: ref },
    { document: bytes },
    { reference: ref, document: bytes, extra: 'secret' },
    { reference: ref, document: 'café' },
    { reference: ref, document: new ArrayBuffer(8) },
    { reference: ref, document: [1, 2, 3] },
    { reference: null, document: bytes },
  ];
  for (const result of results) {
    const { host } = makeHost({ resolve: () => result });
    await rejectsWith(input, host, 'INVALID_SOURCE');
  }
});

test('rejects changed document bytes, mismatched slices and naive unicode offsets', async () => {
  const ref = reference();
  const input = inputWith([ref]);

  const appended = new Uint8Array(bytes.length + 1);
  appended.set(bytes);
  appended[bytes.length] = 0;
  const { host: appendHost } = makeHost({ document: appended });
  await rejectsWith(input, appendHost, 'INVALID_SOURCE');

  const edited = bytes.slice();
  edited[sliceStart] ^= 0x01;
  const { host: editHost } = makeHost({ document: edited });
  await rejectsWith(input, editHost, 'INVALID_SOURCE');

  const { host } = makeHost();
  const badHash = reference({ content_hash: digest(Buffer.from('different')) });
  await rejectsWith(inputWith([badHash]), host, 'INVALID_SOURCE');

  const outOfRange = reference({
    start_offset: bytes.length,
    end_offset: bytes.length + 2,
    content_hash: digest(Buffer.from('xx')),
  });
  await rejectsWith(inputWith([outOfRange]), host, 'INVALID_SOURCE');

  const jsStart = text.indexOf(chunkText);
  assert.notEqual(jsStart, sliceStart);
  const naive = reference({
    start_offset: jsStart,
    end_offset: jsStart + chunkText.length,
  });
  await rejectsWith(inputWith([naive]), host, 'INVALID_SOURCE');
});

test('validates and copies input before awaiting authorization', async () => {
  const first = reference();
  const original = structuredClone(first);
  const input = inputWith([first]);
  const gate = Promise.withResolvers();
  let approved;
  let seen;
  const host = {
    authorize(request) {
      approved = request;
      assert.ok(Object.isFrozen(request));
      assert.ok(Object.isFrozen(request.references));
      assert.ok(Object.isFrozen(request.references[0]));
      assert.throws(() => { request.references[0].chunk_id = 'changed'; }, TypeError);
      return gate.promise.then(() => ({
        workspace_id: 'cedar', facts, retrieval,
        async resolve(ref) {
          seen = ref;
          return { reference: { ...ref }, document: bytes };
        },
      }));
    },
  };
  const pending = verifyRunEvidence(input, host);
  input.fact_snapshot_id = 'facts-v2';
  input.references[0].chunk_id = 'tampered';
  input.references[0].content_hash = digest(Buffer.from('tampered'));
  input.references.push(reference({ run_id: 'run-2', chunk_id: 'chunk-2' }));
  gate.resolve();
  const result = await pending;
  assert.deepEqual(approved, inputWith([original]));
  assert.deepEqual(seen, original);
  assert.deepEqual(result.references, [original]);
});

test('rejects aborted operations before and during authorization and resolution', async () => {
  const input = inputWith();
  const before = new AbortController();
  before.abort('private');
  let authorizations = 0;
  const pre = makeHost({
    signal: before.signal,
    authorize() { authorizations++; return null; },
  });
  await rejectsWith(input, pre.host, 'CANCELLED');
  assert.equal(authorizations, 0);

  const caller = new AbortController();
  const authGate = Promise.withResolvers();
  let resolutions = 0;
  const { host: duringAuth } = makeHost({
    signal: caller.signal,
    authorize: () => authGate.promise,
  });
  const pendingAuth = verifyRunEvidence(input, duringAuth);
  caller.abort('private-reason');
  await assert.rejects(pendingAuth, error =>
    error instanceof AnalysisError && error.code === 'CANCELLED' &&
    error.message === 'CANCELLED' && error.cause === undefined);
  authGate.resolve({
    workspace_id: 'cedar', facts, retrieval,
    resolve(ref) { resolutions++; return { reference: { ...ref }, document: bytes }; },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(resolutions, 0);

  const caller2 = new AbortController();
  const started = Promise.withResolvers();
  const resolveGate = Promise.withResolvers();
  let resolveSignal;
  const { host: duringResolve } = makeHost({
    signal: caller2.signal,
    authorize: () => ({
      workspace_id: 'cedar', facts, retrieval,
      resolve(ref, signal) {
        resolveSignal = signal;
        started.resolve();
        return resolveGate.promise;
      },
    }),
  });
  const pendingResolve = verifyRunEvidence(input, duringResolve);
  await started.promise;
  caller2.abort('private-reason');
  await assert.rejects(pendingResolve, error =>
    error instanceof AnalysisError && error.code === 'CANCELLED' &&
    error.message === 'CANCELLED' && error.cause === undefined);
  assert.equal(resolveSignal.aborted, true);
  resolveGate.resolve({ reference: { ...reference() }, document: bytes });
  await new Promise(resolve => setImmediate(resolve));

  const caller3 = new AbortController();
  const late = Promise.withResolvers();
  const { host: lateHost } = makeHost({
    signal: caller3.signal,
    authorize: () => late.promise,
  });
  const pendingLate = verifyRunEvidence(input, lateHost);
  caller3.abort();
  await assert.rejects(pendingLate, { code: 'CANCELLED' });
  late.reject(new Error('private policy error'));
  await new Promise(resolve => setImmediate(resolve));
});

test('a shared caller signal still cancels evidence resolution if another listener stops propagation', async () => {
  const caller = new AbortController();
  const block = event => event.stopImmediatePropagation();
  caller.signal.addEventListener('abort', block);
  const { host, state } = makeHost({
    signal: caller.signal,
    resolve(ref) {
      caller.abort('private reason');
      return { reference: ref, document: bytes };
    },
  });
  await rejectsWith(inputWith([reference(), reference({ run_id: 'run-2' })]), host, 'CANCELLED');
  assert.equal(state.resolutions, 1);
  assert.deepEqual(getEventListeners(caller.signal, 'abort'), [block]);

  const { signal } = new AbortController();
  await verifyRunEvidence(inputWith(), makeHost({ signal }).host);
  assert.deepEqual(getEventListeners(signal, 'abort'), []);
});

test('never exposes document text, workspace or credentials in results or errors', async () => {
  const secret = 'TOP-SECRET-DOCUMENT-TEXT';
  const document = new TextEncoder().encode(secret);
  const ref = reference({
    document_version: digest(document), start_offset: 0, end_offset: document.length,
    content_hash: digest(document),
  });
  const input = inputWith([ref]);
  const { host } = makeHost({
    document, grant: { workspace_id: 'workspace-private-token' },
  });
  const result = await verifyRunEvidence(input, host);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes('workspace-private-token'), false);

  const { host: failing } = makeHost({
    authorize: () => { throw new Error('token=private-credential'); },
  });
  await assert.rejects(verifyRunEvidence(input, failing), error =>
    error instanceof AnalysisError && error.code === 'ACCESS_DENIED' &&
    error.message === 'ACCESS_DENIED' && error.cause === undefined &&
    !error.stack.includes('private-credential'));
});

test('reports signed observation gaps without losing submillisecond precision', async () => {
  const { host } = makeHost({ grant: {
    facts: { ...facts, observed_at: '2026-12-01T01:00:01Z' },
    retrieval: { ...retrieval, observed_at: '2026-12-01T01:00:00.999999999Z' },
  } });
  const proof = await verifyRunEvidence(inputWith(), host);
  assert.equal(proof.gap_ns, '-1');
  await rejectsWith(inputWith([]), host, 'INVALID_REQUEST');
  const large = makeHost({ document: new Uint8Array(64 * 1024 * 1024 + 1) });
  await rejectsWith(inputWith(), large.host, 'LIMIT_EXCEEDED');
});

test('a stalled evidence resolution times out at the optional request deadline', { timeout: 5000 }, async () => {
  const caller = new AbortController();
  const input = inputWith(undefined, { timeout_ms: 50 });
  const stalled = makeHost({ signal: caller.signal, resolve: () => new Promise(() => {}) });
  const started = performance.now();
  await rejectsWith(input, stalled.host, 'TIMEOUT');
  assert.ok(performance.now() - started < 1000);
  assert.deepEqual(getEventListeners(caller.signal, 'abort'), []);

  const fast = makeHost();
  const result = await verifyRunEvidence(inputWith(undefined, { timeout_ms: 1000 }), fast.host);
  assert.deepEqual(result.references, [reference()]);
});

test('bounds the optional evidence request deadline before calling the host', async () => {
  const { host, state } = makeHost({ resolve: () => new Promise(() => {}) });
  for (const timeout_ms of [0, -1, 1.5, '100', null, NaN]) {
    await rejectsWith(inputWith(undefined, { timeout_ms }), host, 'INVALID_REQUEST');
  }
  await rejectsWith(inputWith(undefined, { timeout_ms: 60_001 }), host, 'LIMIT_EXCEEDED');
  assert.equal(state.authorizations, 0);
});

test('the full document budget is cumulative even for several chunks of one document', async () => {
  const document = Buffer.alloc(32 * 1024 * 1024, 0x61);
  const tiny = document.subarray(0, 1);
  const slice = { document_version: digest(document), start_offset: 0, end_offset: 1, content_hash: digest(tiny) };
  const refs = ['one', 'two'].map(chunk_id => reference({ ...slice, chunk_id }));
  const { host } = makeHost({ resolve: ref => ({
    reference: ref, document: ref.chunk_id === 'third' ? tiny : document,
  }) });
  assert.equal((await verifyRunEvidence(inputWith(refs), host)).references.length, 2);
  const extra = reference({ ...slice, document_version: digest(tiny), chunk_id: 'third' });
  await rejectsWith(inputWith([...refs, extra]), host, 'LIMIT_EXCEEDED');
});
