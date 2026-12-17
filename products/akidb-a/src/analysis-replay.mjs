// Licensed under the Apache License, Version 2.0.

import { createHash } from 'node:crypto';
import { authorizeDataset } from './catalog.mjs';
import { check, fields, freeze, identifier } from './contract.mjs';
import { digest, modelDigest } from './runtime.mjs';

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
