// Licensed under the Apache License, Version 2.0.

import { check } from './contract.mjs';
import { digest } from './runtime.mjs';

const draftProofs = new WeakMap();

function draftIdentity({ manifest, evidence }) {
  const { result_fingerprint, manifest_id, replay_of, replay_unavailable } = manifest;
  const identity = [result_fingerprint, manifest_id, replay_of, replay_unavailable];
  for (const { evidence_id, query_id } of evidence) identity.push(evidence_id, query_id);
  return identity;
}

// Bind the fingerprint to its in-process authorization and the original IDs
// that the public, replay-stable fingerprint deliberately leaves out.
export function sealAnalysisDraft(request, draft) {
  check(!draftProofs.has(request), 'INVALID_RESULT');
  draftProofs.set(request, draftIdentity(draft));
}

export function verifyAnalysisDraft(request, draft) {
  const expected = draftProofs.get(request);
  if (!expected && draft.manifest.planner_version < 9) return;
  const actual = draftIdentity(draft);
  check(expected?.length === actual.length && expected.every((value, index) => value === actual[index]),
    'INVALID_RESULT');
}

function evidenceLinks(evidence) {
  const byId = new Map();
  for (const [index, { evidence_id }] of evidence.entries()) {
    check(evidence_id !== undefined && !byId.has(evidence_id), 'INVALID_RESULT');
    byId.set(evidence_id, index);
  }
  return ids => ids.map(id => {
    check(byId.has(id), 'INVALID_RESULT');
    return byId.get(id);
  });
}

// One path identifies an exact contribution or a complete typed summary.
// Children use earlier nodes only. Every edge targets an ordered query.
export function claimGraph(result) {
  const indices = evidenceLinks(result.evidence);
  const nodes = [];
  const ids = new Set();
  function add(claim_id, path, operator, record, parent_claim_id) {
    check(!ids.has(claim_id) && (!parent_claim_id || ids.has(parent_claim_id)), 'INVALID_RESULT');
    const evidence_indices = indices(record.evidence_ids);
    check(evidence_indices.length > 0, 'INVALID_RESULT');
    nodes.push({ claim_id, path, operator, evidence_indices, ...(parent_claim_id && { parent_claim_id }) });
    ids.add(claim_id);
  }
  const { population, series, comparison, quality } = result;
  if (population) add('population', '/population', 'catalog_population', population);
  for (const key of ['claims', 'remainders']) {
    for (const [i, claim] of (result[key] ?? []).entries()) {
      const operator = claim.type === 'ratio_contribution' ? 'symmetric_ratio_change' : 'additive_difference';
      add(claim.claim_id, `/${key}/${i}`, operator, claim, claim.parent_claim_id);
    }
  }
  if (series) {
    add('series', '/series', 'seasonal_mad', series);
    if (series.trend) add('trend', '/series/trend', 'seasonal_theil_sen', series, 'series');
  }
  if (comparison) add('comparison', '/comparison', 'welch_t', comparison);
  if (quality) {
    add('quality', '/quality', 'catalog_aggregate', quality);
    for (const [i, dimension] of quality.dimensions.entries()) {
      add('quality-' + i, '/quality/dimensions/' + i, 'total_variation', dimension, 'quality');
    }
  }
  return nodes;
}

// A replay gets new query and session IDs. Preserve the graph by addressing
// each evidence record by its ordered position. Never rewrite customer keys.
export function resultFingerprint(request, result) {
  const { manifest_id, replay_of, replay_unavailable, result_fingerprint, ...manifest } = result.manifest;
  const indices = evidenceLinks(result.evidence);
  const evidence = result.evidence.map(record => {
    const { evidence_id, query_id, manifest_ref, ...view } = record;
    return view;
  });
  const linked = entry => ({ ...entry, evidence_ids: indices(entry.evidence_ids) });
  const normalized = { ...result, manifest, evidence, claims: result.claims.map(linked) };
  if (result.remainders) normalized.remainders = result.remainders.map(linked);
  for (const key of ['series', 'comparison', 'population']) {
    if (result[key]) normalized[key] = linked(result[key]);
  }
  if (result.quality) {
    normalized.quality = { ...linked(result.quality), dimensions: result.quality.dimensions.map(linked) };
  }
  return digest({ request, result: normalized });
}
