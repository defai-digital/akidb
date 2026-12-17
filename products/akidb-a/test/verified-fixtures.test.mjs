// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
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
