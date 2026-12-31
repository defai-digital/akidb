// Licensed under the Apache License, Version 2.0.

import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { AnalysisError, check, fields, identifier, items, observationNs, positive } from './contract.mjs';

const MAX_REFERENCES = 32;
const MAX_SLICE_BYTES = 262_144;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 60_000;
const SHA256 = /^[0-9a-f]{64}$/;
const REFERENCE_KEYS = [
  'run_id', 'document_id', 'document_version', 'chunk_id',
  'start_offset', 'end_offset', 'content_hash',
];

function plain(value) {
  return typeof value === 'object' && value !== null &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function sha256(value) {
  return typeof value === 'string' && SHA256.test(value);
}

function version(value) {
  if (value === undefined) return 1;
  check(Number.isSafeInteger(value) && value > 0, 'INVALID_SOURCE');
  return value;
}

export function validateEvidenceRequest(input) {
  fields(input, ['fact_snapshot_id', 'references'], ['common_cutoff', 'timeout_ms']);
  check(identifier(input.fact_snapshot_id));
  if (Object.hasOwn(input, 'common_cutoff')) check(input.common_cutoff === false);
  if (Object.hasOwn(input, 'timeout_ms')) {
    check(positive(input.timeout_ms));
    check(input.timeout_ms <= MAX_TIMEOUT_MS, 'LIMIT_EXCEEDED');
  }
  const raw = items(input.references, MAX_REFERENCES, 'LIMIT_EXCEEDED');
  check(raw.length > 0);

  const seen = new Set();
  const references = raw.map(item => {
    fields(item, REFERENCE_KEYS);
    const ref = {
      run_id: item.run_id, document_id: item.document_id, document_version: item.document_version,
      chunk_id: item.chunk_id, start_offset: item.start_offset, end_offset: item.end_offset,
      content_hash: item.content_hash,
    };
    check(identifier(ref.run_id) && identifier(ref.document_id) && identifier(ref.chunk_id));
    check(sha256(ref.document_version) && sha256(ref.content_hash));
    const { start_offset: start, end_offset: end } = ref;
    check(Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start);
    check(end - start <= MAX_SLICE_BYTES, 'LIMIT_EXCEEDED');
    const key = ref.run_id + '\0' + ref.document_id + '\0' + ref.chunk_id;
    check(!seen.has(key));
    seen.add(key);
    return Object.freeze(ref);
  });
  return Object.freeze({
    fact_snapshot_id: input.fact_snapshot_id, references: Object.freeze(references),
    ...(Object.hasOwn(input, 'timeout_ms') && { timeout_ms: input.timeout_ms }),
  });
}

function permit(request, grant, chart, maxGapMs) {
  const denied = 'ACCESS_DENIED';
  check(grant && typeof grant === 'object', denied);
  check(identifier(grant.workspace_id), denied);
  check(typeof grant.resolve === 'function', denied);

  const facts = grant.facts;
  check(facts && typeof facts === 'object' && facts.complete === true, 'INCOMPLETE_SOURCE');
  check(identifier(facts.snapshot_id), 'INVALID_SOURCE');
  const factTime = observationNs(facts.observed_at);
  const factsVersion = version(facts.version);
  check(facts.snapshot_id === request.fact_snapshot_id, chart ? 'INVALID_SOURCE' : denied);
  if (chart) {
    check(grant.workspace_id === chart.workspace, denied);
    check(factsVersion === chart.source.version && facts.snapshot_id === chart.source.snapshot_id &&
      facts.observed_at === chart.source.observed_at && facts.cutoff_revision === chart.cutoff, 'INVALID_SOURCE');
  }

  const retrieval = grant.retrieval;
  check(retrieval && typeof retrieval === 'object', 'INVALID_SOURCE');
  check(identifier(retrieval.snapshot_id), 'INVALID_SOURCE');
  const retrievalTime = observationNs(retrieval.observed_at);
  const retrievalVersion = version(retrieval.version);
  const gap = retrievalTime - factTime;
  if (chart) check((gap < 0n ? -gap : gap) <= BigInt(maxGapMs) * 1_000_000n, 'INVALID_SOURCE');

  return {
    facts: {
      snapshot_id: facts.snapshot_id, observed_at: facts.observed_at, version: factsVersion,
    },
    retrieval: {
      snapshot_id: retrieval.snapshot_id, observed_at: retrieval.observed_at,
      version: retrievalVersion,
    },
    gap_ns: String(gap), resolve: grant.resolve.bind(grant),
  };
}

function sameReference(recorded, expected) {
  if (!plain(recorded)) return false;
  if (Reflect.ownKeys(recorded).length !== REFERENCE_KEYS.length) return false;
  for (const key of REFERENCE_KEYS) {
    const descriptor = Object.getOwnPropertyDescriptor(recorded, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value') ||
        descriptor.value !== expected[key]) return false;
  }
  return true;
}

function accept(result, reference, remaining) {
  if (result === null || result === undefined) throw new AnalysisError('ACCESS_DENIED');
  check(plain(result), 'INVALID_SOURCE');
  check(Reflect.ownKeys(result).length === 2, 'INVALID_SOURCE');
  const referenceField = Object.getOwnPropertyDescriptor(result, 'reference');
  const documentField = Object.getOwnPropertyDescriptor(result, 'document');
  check(referenceField && Object.hasOwn(referenceField, 'value') &&
    documentField && Object.hasOwn(documentField, 'value'), 'INVALID_SOURCE');
  check(sameReference(referenceField.value, reference), 'INVALID_SOURCE');

  const document = documentField.value;
  check(document instanceof Uint8Array, 'INVALID_SOURCE');
  check(document.byteLength <= remaining, 'LIMIT_EXCEEDED');
  const full = createHash('sha256').update(document).digest('hex');
  check(full === reference.document_version, 'INVALID_SOURCE');
  check(reference.end_offset <= document.byteLength, 'INVALID_SOURCE');
  const slice = document.subarray(reference.start_offset, reference.end_offset);
  check(slice instanceof Uint8Array &&
    slice.byteLength === reference.end_offset - reference.start_offset, 'INVALID_SOURCE');
  const content = createHash('sha256').update(slice).digest('hex');
  check(content === reference.content_hash, 'INVALID_SOURCE');
  return document.byteLength;
}

export async function authorizeEvidence(request, authorize, signal, chart, maxGapMs) {
  signal.throwIfAborted();
  let grant;
  try {
    grant = await authorize(request, signal);
  } catch {
    signal.throwIfAborted();
    throw new AnalysisError('ACCESS_DENIED');
  }
  signal.throwIfAborted();
  try {
    return permit(request, grant, chart, maxGapMs);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof AnalysisError) throw error;
    throw new AnalysisError('INVALID_SOURCE');
  }
}

export async function resolveEvidence(request, access, signal) {
  let remaining = 64 * 1024 * 1024;
  for (const reference of request.references) {
    signal.throwIfAborted();
    let resolved;
    try {
      resolved = await access.resolve(reference, signal);
    } catch {
      signal.throwIfAborted();
      throw new AnalysisError('ACCESS_DENIED');
    }
    signal.throwIfAborted();
    try {
      remaining -= accept(resolved, reference, remaining);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof AnalysisError) throw error;
      throw new AnalysisError('INVALID_SOURCE');
    }
  }
  signal.throwIfAborted();
  return {
    common_cutoff: false,
    observations: [
      { source: 'facts', ...access.facts, complete: true },
      { source: 'retrieval', ...access.retrieval },
    ],
    gap_ns: access.gap_ns, references: request.references,
  };
}

/** Validate host-authorized run evidence from independent facts and retrieval sources. */
export async function verifyRunEvidence(input, host) {
  const started = performance.now();
  const request = validateEvidenceRequest(input);
  check(typeof host?.authorize === 'function', 'ACCESS_DENIED');
  const caller = host.signal;
  check(!caller?.aborted, 'CANCELLED');

  const controller = new AbortController();
  const { signal } = controller;
  const cancel = () => controller.abort(new AnalysisError('CANCELLED'));
  const timeout = () => controller.abort(new AnalysisError('TIMEOUT'));
  const listener = caller && addAbortListener(caller, cancel);
  const timeoutMs = request.timeout_ms ?? DEFAULT_TIMEOUT_MS;
  const remaining = () => timeoutMs - (performance.now() - started);
  const timer = setTimeout(timeout, Math.max(1, Math.ceil(remaining())));
  const stopped = new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  try {
    const access = await Promise.race([authorizeEvidence(request, host.authorize.bind(host), signal), stopped]);
    return await Promise.race([resolveEvidence(request, access, signal), stopped]);
  } finally {
    clearTimeout(timer);
    listener?.[Symbol.dispose]();
  }
}
