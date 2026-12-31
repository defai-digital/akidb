// Licensed under the Apache License, Version 2.0.

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { copyAnalysisGoal } from './analysis-contracts.mjs';
import { authorizeDataset } from './catalog.mjs';
import { AnalysisError, check, fields, freeze, identifier } from './contract.mjs';
import { canonical, digest, modelDigest } from './runtime.mjs';

// Only a published SDK object can address a receipt. Keep approved catalog
// paths, never a database, a host callback, raw rows or owner predicates.
const receipts = new WeakMap();
const reuseFields = ['principal_id', 'policy_version', 'source_version', 'data_revision'];
export const replayContext = Object.freeze({ purpose: 'replay' });
export const evidenceContext = Object.freeze({ purpose: 'evidence' });

function reusable(scope) {
  try {
    fields(scope, reuseFields);
    return reuseFields.every(key => identifier(scope[key]) && scope[key].trim());
  } catch {
    return false;
  }
}

function pin(access, grant) {
  const { workspace, constraints, source } = access;
  const { reuse, budget } = grant;
  const permits = keys => Array.isArray(keys) ? keys.toSorted() : [];
  return {
    policy: digest([workspace, constraints.map(digest).sort(), reuse?.principal_id, reuse?.policy_version,
      permits(grant.metrics), permits(grant.dimensions), permits(grant.profiles),
      budget.max_rows, budget.max_bytes, budget.timeout_ms]),
    source: digest([source.snapshot_id, source.observed_at, grant.snapshot.coverage,
      reuse?.source_version, reuse?.data_revision]),
  };
}

function match(current, expected) {
  check(current.policy === expected.policy, 'ACCESS_DENIED');
  check(current.source === expected.source, 'INVALID_SOURCE');
}

export function historyFor(model, session, evidenceId) {
  const receipt = receipts.get(session);
  const replay = evidenceId === undefined;
  check(receipt && (!replay || receipt.retained), replay ? 'REPLAY_UNAVAILABLE' : 'UNKNOWN_EVIDENCE');
  check(receipt.model === modelDigest(model), 'INVALID_SOURCE');
  const evidence = !replay && session.result.evidence.find(entry => entry.evidence_id === evidenceId);
  if (!replay) check(evidence, 'UNKNOWN_EVIDENCE');
  return { session, receipt, evidence };
}

// A retained step has either an authorized input digest or a limit that
// prevented observation. Never treat absent data as a successful read.
function validStep(step) {
  return typeof step.fallback === 'boolean' && (step.limit === null
    ? typeof step.input === 'string'
    : (step.limit === 'budget' || step.limit === 'capacity') && step.input === undefined);
}

// Authorize the entire published path before replay can dispatch even the
// first query. The executor also checks the grant again at each actual read.
export async function preflight(model, prior, access, grant, plan, authorize) {
  const { session, receipt, evidence } = prior;
  if (!evidence) check(reusable(grant.reuse), 'REPLAY_UNAVAILABLE');
  match(pin(access, grant), receipt.initial);
  check(plan.plan_fingerprint === session.result.manifest.plan_fingerprint, 'ACCESS_DENIED');
  for (const entry of receipt.steps) {
    if (evidence && entry.id !== evidence.evidence_id) continue;
    if (!evidence) check(validStep(entry), 'INVALID_RESULT');
    const current = await authorize(entry.plan, entry.operation);
    const authorized = authorizeDataset(model, entry.plan, current);
    if (!evidence) check(reusable(current.reuse), 'REPLAY_UNAVAILABLE');
    match(pin(authorized, current), entry.pin);
  }
}

export function createAnalysisHistory(model, input, access, grant, retain, prior) {
  const retained = retain === true && reusable(grant.reuse);
  if (prior) check(retained, 'REPLAY_UNAVAILABLE');
  const initial = pin(access, grant);
  const steps = [];
  return {
    replay: !!prior,
    manifest: prior ? { replay_of: prior.session.session_id } : retained ? {} : {
      replay_unavailable: retain ? 'A complete owner reuse scope is required.' :
        'The host has not provided a retained replay source.',
    },
    approved(plan, operation, access, grant) {
      const scope = pin(access, grant);
      const expected = prior?.receipt.steps[steps.length];
      if (prior) {
        check(expected && expected.operation === operation && digest(plan) === digest(expected.plan), 'INVALID_RESULT');
        match(scope, expected.pin);
      }
      const step = { plan, operation, pin: scope, fallback: expected?.fallback ?? false, limit: expected?.limit ?? null };
      steps.push(step);
      return {
        replayFallback: expected?.fallback,
        replayLimit: expected?.limit,
        recordFallback() { step.fallback = true; },
        recordLimit(capped) { step.limit = capped ? 'budget' : 'capacity'; },
        observe(result) {
          step.id = result.query_id;
          if (retained) {
            // The catalog fixes row and column order. Include unreported cells
            // and exact ratio components even if a rounded answer is unchanged.
            step.input = createHash('sha256').update(JSON.stringify([
              result.rows, result.ratio_components, result.profile,
            ])).digest('hex');
            if (prior) check(step.input === expected.input, 'INVALID_RESULT');
          }
        },
      };
    },
    publish(session) {
      const { manifest, evidence } = session.result;
      if (retained) check(steps.every(validStep), 'INVALID_RESULT');
      if (prior) {
        check(retained && steps.length === prior.receipt.steps.length &&
          steps.every((step, index) => {
            const expected = prior.receipt.steps[index];
            return step.input === expected.input && step.fallback === expected.fallback && step.limit === expected.limit;
          }) &&
          manifest.result_fingerprint === prior.session.result.manifest.result_fingerprint, 'INVALID_RESULT');
      }
      const ids = new Set(steps.map(step => step.id));
      check(evidence.every(entry => ids.has(entry.evidence_id)), 'INVALID_RESULT');
      receipts.set(session, { model: modelDigest(model), input: freeze(input), retained, initial, steps });
    },
  };
}

const receiptFormat = 'akidb-a-analysis-receipt';
const receiptVersion = 1;
const bigintTag = '$akidb_bigint';
const escapedTag = '$akidb_object';
const receiptRecordFields = ['format', 'version', 'session_id', 'model_digest', 'session', 'receipt', 'mac'];
const receiptPayloadFields = ['input', 'retained', 'initial', 'steps'];
const pinFields = ['policy', 'source'];
const stepFields = ['plan', 'operation', 'pin', 'fallback', 'limit'];
const stepOptionals = ['id', 'input'];
const sessionFields = ['schema_version', 'session_id', 'request', 'status', 'budget_usage', 'result'];
const resultFields = ['outcome', 'manifest', 'claims', 'evidence', 'warnings'];
const resultOptionals = ['claim_graph', 'series', 'quality', 'comparison', 'remainders', 'population'];
const hexDigest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

function plainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function exactFields(value, required, optional = []) {
  if (!plainRecord(value)) return false;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || (!required.includes(key) && !optional.includes(key))) return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) return false;
  }
  return required.every(key => Object.hasOwn(value, key));
}

function storedReceipt(session) {
  return ((typeof session === 'object' && session !== null) || typeof session === 'function')
    ? receipts.get(session) : undefined;
}

function exportKey(options) {
  check(plainRecord(options) && options.key instanceof Uint8Array && options.key.byteLength >= 32,
    'INVALID_REQUEST');
  return options.key;
}

// Plain JSON cannot carry BigInt. Tag it only when present so ordinary records
// keep the published shape, and escape objects that happen to use our tags.
function encodeValue(value) {
  if (typeof value === 'bigint') return { [bigintTag]: value.toString() };
  if (Array.isArray(value)) return value.map(encodeValue);
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value);
    if (Object.hasOwn(value, bigintTag) || Object.hasOwn(value, escapedTag)) {
      return { [escapedTag]: keys.map(key => [key, encodeValue(value[key])]) };
    }
    const copy = {};
    for (const key of keys) copy[key] = encodeValue(value[key]);
    return copy;
  }
  return value;
}

function decodeValue(value) {
  if (Array.isArray(value)) return value.map(decodeValue);
  if (value !== null && typeof value === 'object') {
    check(plainRecord(value), 'INVALID_RESULT');
    const keys = Object.keys(value);
    if (Object.hasOwn(value, escapedTag)) {
      check(keys.length === 1 && Array.isArray(value[escapedTag]), 'INVALID_RESULT');
      const copy = {};
      for (const entry of value[escapedTag]) {
        check(Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' &&
          !Object.hasOwn(copy, entry[0]), 'INVALID_RESULT');
        Object.defineProperty(copy, entry[0], {
          value: decodeValue(entry[1]), enumerable: true, writable: true, configurable: true,
        });
      }
      return copy;
    }
    if (Object.hasOwn(value, bigintTag)) {
      const text = value[bigintTag];
      check(keys.length === 1 && typeof text === 'string' && /^(0|-?[1-9][0-9]*)$/.test(text), 'INVALID_RESULT');
      return BigInt(text);
    }
    const copy = {};
    for (const key of keys) {
      Object.defineProperty(copy, key, {
        value: decodeValue(value[key]), enumerable: true, writable: true, configurable: true,
      });
    }
    return copy;
  }
  return value;
}

function macPayload(record) {
  const { format, version, session_id, model_digest, session, receipt } = record;
  return { format, version, session_id, model_digest, session, receipt };
}

function receiptMac(payload, key) {
  return createHmac('sha256', key).update(JSON.stringify(canonical(payload))).digest();
}

/** Export a published session's receipt as a keyed, JSON-serializable record. */
export function exportAnalysisReceipt(model, session, options) {
  const key = exportKey(options);
  const receipt = storedReceipt(session);
  check(receipt, 'UNKNOWN_EVIDENCE');
  const model_digest = modelDigest(model);
  check(receipt.model === model_digest, 'INVALID_SOURCE');
  const record = {
    format: receiptFormat,
    version: receiptVersion,
    session_id: session.session_id,
    model_digest,
    // Normalize through JSON before signing so that undefined members and
    // negative zero cannot make a stored copy fail its own MAC.
    session: JSON.parse(JSON.stringify(encodeValue(session))),
    receipt: JSON.parse(JSON.stringify(encodeValue({
      input: receipt.input,
      retained: receipt.retained,
      initial: receipt.initial,
      steps: receipt.steps,
    }))),
  };
  record.mac = receiptMac(macPayload(record), key).toString('hex');
  return record;
}

function validatePin(pin) {
  check(exactFields(pin, pinFields) && hexDigest(pin.policy) && hexDigest(pin.source), 'INVALID_RESULT');
}

function validateReceipt(receipt) {
  check(exactFields(receipt, receiptPayloadFields), 'INVALID_RESULT');
  check(plainRecord(receipt.input) && typeof receipt.retained === 'boolean', 'INVALID_RESULT');
  validatePin(receipt.initial);
  check(Array.isArray(receipt.steps), 'INVALID_RESULT');
  for (const step of receipt.steps) {
    check(exactFields(step, stepFields, stepOptionals), 'INVALID_RESULT');
    check(plainRecord(step.plan) && (step.operation === 'analyze' || step.operation === 'profile'), 'INVALID_RESULT');
    validatePin(step.pin);
    check(typeof step.fallback === 'boolean' &&
      (step.limit === null || step.limit === 'budget' || step.limit === 'capacity'), 'INVALID_RESULT');
    if (Object.hasOwn(step, 'id')) check(identifier(step.id), 'INVALID_RESULT');
    if (Object.hasOwn(step, 'input')) check(typeof step.input === 'string', 'INVALID_RESULT');
    if (receipt.retained) {
      check(validStep(step), 'INVALID_RESULT');
      // observe() stores a SHA-256 digest of each completed read.
      if (step.limit === null) check(hexDigest(step.input), 'INVALID_RESULT');
    }
  }
  let input;
  try {
    input = copyAnalysisGoal(receipt.input);
  } catch {
    throw new AnalysisError('INVALID_RESULT');
  }
  return { input, retained: receipt.retained, initial: receipt.initial, steps: receipt.steps };
}

function validateSession(session, sessionId) {
  check(exactFields(session, sessionFields), 'INVALID_RESULT');
  check(session.schema_version === 1 && identifier(session.session_id) &&
    session.session_id === sessionId, 'INVALID_RESULT');
  check(plainRecord(session.request) && plainRecord(session.budget_usage), 'INVALID_RESULT');
  check(session.status === 'completed' || session.status === 'partial', 'INVALID_RESULT');
  check(exactFields(session.result, resultFields, resultOptionals), 'INVALID_RESULT');
  check(typeof session.result.outcome === 'string' && plainRecord(session.result.manifest) &&
    Array.isArray(session.result.claims) && Array.isArray(session.result.evidence) &&
    Array.isArray(session.result.warnings), 'INVALID_RESULT');
}

/** Validate a keyed receipt record and register its rebuilt session object. */
export function importAnalysisReceipt(model, record, options) {
  const key = exportKey(options);
  try {
    // A record is JSON by contract. Copy it once so that the MAC, decoding
    // and registration all read the same values, even from a proxy or getter.
    try {
      record = JSON.parse(JSON.stringify(record));
    } catch {
      throw new AnalysisError('INVALID_RESULT');
    }
    check(exactFields(record, receiptRecordFields), 'INVALID_RESULT');
    check(record.format === receiptFormat && record.version === receiptVersion, 'INVALID_RESULT');
    check(identifier(record.session_id) && hexDigest(record.model_digest) && hexDigest(record.mac), 'INVALID_RESULT');
    check(plainRecord(record.session) && plainRecord(record.receipt), 'INVALID_RESULT');
    let expected;
    try {
      expected = receiptMac(macPayload(record), key);
    } catch {
      throw new AnalysisError('INVALID_RESULT');
    }
    const actual = Buffer.from(record.mac, 'hex');
    check(actual.length === expected.length && timingSafeEqual(actual, expected), 'INVALID_RESULT');
    let actualModel = null;
    try {
      actualModel = modelDigest(model);
    } catch {
      actualModel = null;
    }
    check(actualModel !== null && record.model_digest === actualModel, 'INVALID_SOURCE');
    const session = decodeValue(record.session);
    const receipt = decodeValue(record.receipt);
    validateSession(session, record.session_id);
    const validated = validateReceipt(receipt);
    // publish() requires every evidence entry to name a recorded step.
    const ids = new Set(validated.steps.map(step => step.id));
    check(session.result.evidence.every(entry => ids.has(entry?.evidence_id)), 'INVALID_RESULT');
    freeze(session);
    receipts.set(session, {
      model: record.model_digest,
      input: freeze(validated.input),
      retained: validated.retained,
      initial: freeze(validated.initial),
      steps: freeze(validated.steps),
    });
    return session;
  } catch (error) {
    if (error instanceof AnalysisError) throw error;
    throw new AnalysisError('INVALID_RESULT');
  }
}
