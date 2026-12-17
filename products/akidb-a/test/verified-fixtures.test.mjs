// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { fixtureSha256 as coverageSha256, pairs } from '../bench/coverage-fixtures.mjs';
import { cases, diagnosis, fixtureSha256, fixtureVersion } from '../bench/verified-fixtures.mjs';

test('a new leading group warrants an empty-population warning only when queried in detail', () => {
  const dates = [['2026-01-01'], ['2026-01-02']];
  const row = (side, region) => ({ day: dates[side][0], region, channel: 'store', units: 1n });
  const rows = [row(0, 'A'), row(1, 'A'), row(1, 'B'), row(1, 'B')];
  const evaluate = (facts, nested, budget) =>
    diagnosis(facts, dates, 'orders', ['region', 'channel'], budget, nested);
  const nested = evaluate(rows, true);
  assert.equal(nested.queries, 6);
  assert.deepEqual(nested.warnings, ['EMPTY_POPULATION']);
  assert.deepEqual(nested.claims.at(-1).parent_group, { region: 'B' });
  assert.deepEqual(evaluate(rows, false).warnings, ['INDEPENDENT_DIMENSION_BREAKDOWNS']);
  assert.deepEqual(evaluate(rows, true, { max_queries: 4 }).warnings, ['QUERY_BUDGET_LIMIT']);
  assert.deepEqual(evaluate(rows, true, { max_depth: 1 }).warnings, ['DEPTH_LIMIT']);
  // One group is still new, but the leading group now spans both windows.
  const other = evaluate([...rows, row(1, 'A'), row(1, 'A'), row(1, 'A')], true);
  assert.deepEqual(other.claims.at(-1).parent_group, { region: 'A' });
  assert.deepEqual(other.warnings, []);
});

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

test('the preview freezes a separate task population and keeps every answerable gap', async () => {
  const preview = await import('../bench/preview-fixtures.mjs');
  const { pinnedPreview } = await import('../bench/verified-grader.mjs');
  const { cases: tasks, seed, fixtureSha256: sha } = preview;
  assert.equal(preview.fixtureVersion, 'akidb-a-verified-preview-v2');
  assert.equal(seed, 0x43098335);
  assert.equal(sha, 'beccb912f8e4f7b587ca07cde1c25bf22c495d9dac3f2c0373e7c2ab6027b087');
  assert.equal(sha, pinnedPreview);
  assert.equal(tasks.length, 188);
  assert.ok(Object.isFrozen(tasks));
  assert.equal(new Set([...tasks, ...cases].map(entry => entry.id)).size, tasks.length + cases.length);
  assert.equal(new Set([...tasks, ...cases].map(entry => JSON.stringify(entry.goal))).size, tasks.length + cases.length);
  const { answerable, negative } = Object.groupBy(tasks, entry => entry.cohort);
  assert.equal(negative.length, 20);
  assert.equal(answerable.length, 168);
  const byGoal = Object.groupBy(answerable, entry => entry.goal.goal);
  assert.equal(byGoal.diagnose_change.length, 72);
  assert.equal(byGoal.profile_quality.length, 32);
  assert.equal(byGoal.discover_anomaly.length, 64);
  assert.equal(answerable.filter(({ expected }) => expected.status === 'completed' && expected.outcome === 'verified').length, 160);
  for (const { grant, goal, expected } of tasks) {
    assert.ok(Object.isFrozen(grant) && Object.isFrozen(goal) && Object.isFrozen(expected));
    assert.equal(goal.baseline_period.end_exclusive, goal.period.start);
    if (expected.series) {
      assert.equal(expected.status === 'partial', expected.series.assessment_missing === 1);
      assert.equal(expected.series.eligible.length, 42 - expected.series.assessment_missing);
    }
  }
  for (const phases of [1, 7]) {
    const series = byGoal.discover_anomaly.filter(entry => entry.goal.season_length === phases);
    assert.equal(series.length, 32);
    assert.equal(series.filter(entry => entry.expected.status === 'partial').length, 4);
    for (const kind of ['pulse', 'shift']) {
      for (const strength of ['moderate', 'strong']) {
        const points = series.filter(entry => entry.stratum === `day/${phases}/${strength}/${kind}`);
        assert.equal(points.length, 4);
        assert.equal(points.flatMap(entry => entry.expected.series.anomalies).length, kind === 'pulse' ? 8 : 16);
      }
    }
  }
});

test('the second preview oracle changes only missing empty-branch warnings', async () => {
  const { cases: current, seed, seedSql } = await import('../bench/preview-fixtures.mjs');
  const { definition, policy } = await import('../bench/verified-fixtures.mjs');
  const original = structuredClone(current);
  const affected = original.filter(entry => entry.expected.warnings?.includes('EMPTY_POPULATION'));
  assert.deepEqual(affected.map(entry => entry.id), ['preview-3', 'preview-5', 'preview-11', 'preview-29', 'preview-35']);
  for (const { expected, goal } of affected) {
    assert.equal(goal.drill_down, true);
    expected.warnings = expected.warnings.filter(warning => warning !== 'EMPTY_POPULATION');
  }
  // Recover the complete first freeze, including all SQL, scopes and labels.
  const bytes = JSON.stringify({ fixtureVersion: 'akidb-a-verified-preview-v1', seed, definition, policy,
    cases: original, seedSql });
  assert.equal(createHash('sha256').update(bytes).digest('hex'),
    '87dd55218642e639a9d2e8d2c36a9bbf05f4493f7d7b3db1254c7cd44f919b73');
});
