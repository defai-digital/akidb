// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtureSha256 as coverageSha256, pairs } from '../bench/coverage-fixtures.mjs';
import { cases, fixtureSha256, fixtureVersion } from '../bench/verified-fixtures.mjs';

test('the frozen evaluation separates distinct answerable goals, refusals and detection strata', () => {
  assert.equal(fixtureVersion, 'akidb-a-verified-holdout-v1');
  assert.equal(fixtureSha256, '54562e266193434dfa0d96cb30ace9156232c4fe502a1a1cc2ed6e61e5b8f35d');
  const answerable = cases.filter(entry => entry.cohort === 'answerable');
  assert.equal(answerable.length, 108);
  assert.equal(new Set(cases.map(entry => entry.id)).size, cases.length);
  assert.equal(new Set(cases.map(entry => JSON.stringify(entry.goal))).size, cases.length);
  assert.equal(cases.filter(entry => entry.cohort === 'negative').length, 14);
  for (const severity of ['moderate', 'strong']) {
    for (const season of [1, 7]) {
      for (const kind of ['spike', 'change']) {
        assert.ok(answerable.some(entry => entry.stratum === `day/${season}/${severity}/${kind}`));
      }
    }
  }
  for (const { expected, goal } of cases) {
    assert.ok(Object.isFrozen(goal) && Object.isFrozen(expected));
    if (!expected.series) continue;
    const { eligible, anomalies, denominators, assessed } = expected.series;
    if (expected.series.season_length > 1) assert.equal(expected.series.baseline_missing, 0);
    assert.deepEqual(denominators, { observed: assessed, positive: anomalies.length, negative: assessed - anomalies.length });
    assert.equal(eligible.length, assessed);
    for (const { period, observed } of anomalies) assert.ok(eligible.some(item => item.period === period && item.observed === observed));
  }
});

test('matched coverage pairs remove one day without moving any other observation', () => {
  assert.equal(coverageSha256, 'ea9cf4d36a8206be82a20ec0902791b643fef27b54bec1f06ac6210475681edf');
  assert.equal(pairs.length, 120);
  assert.equal(new Set(pairs.map(pair => JSON.stringify(pair.full.goal))).size, pairs.length);
  assert.equal(new Set(pairs.flatMap(({ full, gap }) => [full.id, gap.id])).size, pairs.length * 2);
  const day = 86_400_000;
  let hidden = 0, broken = 0;
  for (const { full, gap, missing } of pairs) {
    assert.ok(Object.isFrozen(full.expected) && Object.isFrozen(gap.expected));
    assert.deepEqual(full.goal, gap.goal);
    assert.notEqual(full.grant.snapshot.id, gap.grant.snapshot.id);
    assert.notDeepEqual(full.grant.constraints, gap.grant.constraints);
    assert.deepEqual([full.expected.status, full.expected.outcome], ['completed', 'verified']);
    assert.deepEqual([gap.expected.status, gap.expected.outcome], ['partial', 'partial']);
    const a = full.expected.series, b = gap.expected.series;
    assert.deepEqual([a.assessed, b.assessed, a.assessment_missing, b.assessment_missing], [42, 41, 0, 1]);
    assert.deepEqual(b.eligible, a.eligible.filter(point => point.period !== missing));
    assert.deepEqual(b.anomalies, a.anomalies.filter(point => point.period !== missing));
    const offset = (Date.parse(missing) - Date.parse(full.goal.period.start)) / day;
    const phase = offset % a.season_length;
    const remaining = b.eligible.filter(point => (Date.parse(point.period) - Date.parse(missing)) %
      (day * a.season_length) === 0).length;
    assert.equal(b.trend.phase_observations[phase], remaining);
    assert.ok(b.trend.phase_observations.every(size => size >= 5));
    assert.equal(a.trend.pairs - b.trend.pairs, remaining);
    assert.equal(a.trend.direction, b.trend.direction);
    hidden += a.anomalies.length - b.anomalies.length;
    broken += a.changes.length - b.changes.length;
  }
  assert.equal(hidden, 24);
  assert.equal(broken, 8);
});
