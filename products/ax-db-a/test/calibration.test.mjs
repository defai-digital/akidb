// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runCalibration } from '../bench/calibration.mjs';
import { compareGroups } from '../src/statistics.mjs';

test('seeded calibration reproduces independent families, false rejections, power and coverage', () => {
  const trials = 64;
  const report = runCalibration({ trials });
  assert.deepEqual(report, runCalibration({ trials }));
  assert.equal(report.nominal_alpha, 0.05);
  assert.equal(report.upper_tolerance, 0.01);
  assert.equal(report.within_tolerance, null);
  assert.deepEqual([...new Set(report.results.map(result => result.design))], [
    'balanced_pair', 'balanced', 'unbalanced', 'heteroskedastic',
  ]);
  assert.equal(report.results.length, 8);
  assert.equal(report.total_trials, 8 * trials);
  assert.equal(new Set(report.results.map(result => result.seed)).size, 8);
  for (const result of report.results) {
    const nullContrasts = result.contrasts.filter(contrast => contrast.true_difference === 0);
    const nonNullContrasts = result.contrasts.filter(contrast => contrast.true_difference !== 0);
    assert.equal(result.family_size, result.groups.length * (result.groups.length - 1) / 2);
    assert.equal(result.contrasts.length, result.family_size);
    assert.equal(result.true_nulls, nullContrasts.length);
    assert.equal(result.within_tolerance, null);
    assert.equal(result.family_wise_error === null, nullContrasts.length === 0);
    assert.equal(result.family_power === null, nonNullContrasts.length === 0);
    assert.equal(nonNullContrasts.length, result.condition === 'global_null' ? 0 : result.groups.length - 1);
    if (result.condition === 'global_null') {
      assert.equal(result.family_wise_error.events + result.simultaneous_interval_coverage.events, trials);
    }
    if (result.family_wise_error) {
      const nullCounts = nullContrasts.map(contrast => contrast.rejection.events);
      assert.ok(result.family_wise_error.events >= Math.max(...nullCounts));
      assert.ok(result.family_wise_error.events <= nullCounts.reduce((total, n) => total + n, 0));
    }
    if (result.family_power) {
      const nonNullCounts = nonNullContrasts.map(contrast => contrast.rejection.events);
      assert.ok(result.family_power.events >= Math.max(...nonNullCounts));
      assert.ok(result.family_power.events <= nonNullCounts.reduce((total, n) => total + n, 0));
      assert.ok(result.family_power.events > 0);
    }
    for (const metric of [
      result.family_wise_error, result.family_power, result.simultaneous_interval_coverage,
      ...result.contrasts.map(contrast => contrast.rejection),
    ].filter(Boolean)) {
      assert.equal(metric.trials, trials);
      assert.equal(metric.estimate, metric.events / trials);
      assert.equal(metric.interval.method, 'wilson');
      assert.equal(metric.interval.confidence, 0.95);
      assert.ok(0 <= metric.interval.low && metric.interval.low <= metric.estimate);
      assert.ok(metric.estimate <= metric.interval.high && metric.interval.high <= 1);
    }
  }
});

test('calibration bounds simulation count and the SDK rejects unsupported group designs', () => {
  for (const trials of [0, 0.5, 10_001, Infinity, '100']) {
    assert.throws(() => runCalibration({ trials }), RangeError);
  }
  const a = { name: 'a', values: [1, 2, 4] };
  const b = { name: 'b', values: [4, 6, 7] };
  assert.throws(() => compareGroups({ design: 'paired', groups: [a, b] }), { code: 'INVALID_REQUEST' });
  assert.throws(() => compareGroups({ design: 'independent', groups: [a] }), { code: 'INVALID_REQUEST' });
});

test('a low sample does not silently shrink the planned Bonferroni family', () => {
  const report = compareGroups({
    design: 'independent', groups: [
      { name: 'a', values: [1, 2, 4] },
      { name: 'b', values: [4, 6, 7] },
      { name: 'c', values: [1, null] },
    ],
  });
  assert.equal(report.family_size, 3);
  const [usable, ...unavailable] = report.contrasts;
  assert.equal(usable.p_adjusted, Math.min(1, 3 * usable.p_value));
  assert.equal(unavailable.length, 2);
  for (const contrast of unavailable) {
    assert.equal(contrast.warning, 'INSUFFICIENT_SAMPLE');
    assert.equal(contrast.p_adjusted, null);
    assert.equal(contrast.confidence_interval, null);
    assert.equal(contrast.significant, null);
  }
});
