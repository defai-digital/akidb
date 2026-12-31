// Licensed under the Apache License, Version 2.0.

import test from 'node:test';
import assert from 'node:assert/strict';
import { resultFingerprint } from '../src/analysis-fingerprint.mjs';

const HEX = /^[0-9a-f]{64}$/;
const ev = (id, q, window) => ({
  kind: 'metric', evidence_id: id, query_id: q, manifest_ref: 'm-1', operator: 'catalog_aggregate',
  operator_version: 1, dimension: 'category', window, query_fingerprint: q.toLowerCase(),
});
// Exercise all link shapes together. Session tests check each goal's schema.
const fixture = () => ({
  request: { metric: 'revenue', dimensions: ['category'], filters: { region: 'US' } },
  result: {
    outcome: 'verified',
    manifest: { source: 'wh', metric: 'revenue', manifest_id: 'm-1', operators: ['sum', 'ratio'],
      planner_version: 9, plan_fingerprint: 'plan-a', result_fingerprint: 'old-fp' },
    warnings: ['TOP_K_TRUNCATED'],
    evidence: [ev('E1', 'Q1', 'baseline'), ev('E2', 'Q2', 'assessment')],
    claims: [{ claim_id: 'c1', group: { evidence_ids: 'value', query_id: null, manifest_id: 'id' },
      delta: '3.00', evidence_ids: ['E1', 'E2'] }],
    remainders: [{ claim_id: 'r1', group: { category: 'B' }, delta: '0.10', evidence_ids: ['E2'] }],
    series: { name: 's', evidence_ids: ['E1', 'E2'] },
    comparison: { baseline: 'prev', evidence_ids: ['E2'] },
    population: { size: 10, evidence_ids: ['E1'] },
    quality: { score: 0.99, evidence_ids: ['E1', 'E2'], dimensions: [{ dimension: 'category', evidence_ids: ['E1', 'E2'] }] },
  },
});
const fp = f => resultFingerprint(f.request, f.result);
const setAt = (object, path, value) => {
  const parts = path.split('.');
  const last = parts.pop();
  parts.reduce((target, key) => target[key], object)[last] = value;
};
const reverseKeys = (value) => Array.isArray(value)
  ? value.map(reverseKeys)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).reverse().map((key) => [key, reverseKeys(value[key])]))
    : value;
const rejectsInvalid = f => assert.throws(() => fp(f), { code: 'INVALID_RESULT' });

test('returns a stable lowercase SHA-256 digest', () => {
  const digest = fp(fixture());
  assert.match(digest, HEX);
  assert.equal(fp(fixture()), digest);
});

test('is invariant to object key order at every depth', () => {
  const f = fixture();
  assert.equal(fp(reverseKeys(f)), fp(f));
});

test('drops only volatile manifest and evidence fields', () => {
  const expected = fp(fixture());
  const f = fixture();
  f.result.manifest.replay_unavailable = 'Expired';
  assert.equal(fp(f), expected);
  delete f.result.manifest.replay_unavailable;
  Object.assign(f.result.manifest, { manifest_id: 'm-9', replay_of: 'new', result_fingerprint: 'new-fp' });
  for (const item of f.result.evidence) Object.assign(item, { query_id: `${item.query_id}-x`, manifest_ref: 'm-9' });
  f.result = JSON.parse(JSON.stringify(f.result).replaceAll('"E1"', '"X1"').replaceAll('"E2"', '"X2"'));
  assert.equal(fp(f), expected);
});

test('changes when a single fact or array order changes', () => {
  const expected = fp(fixture());
  const changes = [
    ['request.metric', 'cost'],
    ['result.outcome', 'partial'],
    ['result.manifest.source', 'other'],
    ['result.manifest.metric', 'cost'],
    ['result.manifest.operators', ['ratio', 'sum']],
    ['result.manifest.plan_fingerprint', 'plan-b'],
    ['result.warnings.0', 'exact'],
    ['result.evidence.0.operator', 'avg'],
    ['result.evidence.0.query_fingerprint', 'q9'],
    ['result.claims.0.claim_id', 'c2'],
    ['result.claims.0.delta', '3.01'],
    ['result.claims.0.group.manifest_id', 'id2'],
    ['result.claims.0.group.evidence_ids', 'other'],
    ['result.claims.0.evidence_ids', ['E2', 'E1']],
    ['result.remainders.0.delta', '0.11'],
    ['result.remainders.0.evidence_ids', ['E1', 'E2']],
    ['result.series.evidence_ids', ['E2', 'E1']],
    ['result.comparison.evidence_ids', ['E1', 'E2']],
    ['result.population.evidence_ids', ['E1', 'E2']],
    ['result.quality.score', 1],
    ['result.quality.evidence_ids', ['E2', 'E1']],
    ['result.quality.dimensions.0.dimension', 'region'],
    ['result.quality.dimensions.0.evidence_ids', ['E2', 'E1']],
  ];
  for (const [path, value] of changes) {
    const f = fixture();
    setAt(f, path, value);
    assert.notEqual(fp(f), expected, path);
  }
});

test('rejects unknown evidence ids with INVALID_RESULT', () => {
  const f = fixture();
  f.result.claims[0].evidence_ids.push('E404');
  rejectsInvalid(f);
});

test('rejects duplicate evidence ids with INVALID_RESULT', () => {
  const f = fixture();
  f.result = JSON.parse(JSON.stringify(f.result).replaceAll('"E2"', '"E1"'));
  rejectsInvalid(f);
});
