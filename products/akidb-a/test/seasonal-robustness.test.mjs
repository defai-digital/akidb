// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  runSeasonalPooling, runSeasonalRobustness, seasonalPoolingSha256, seasonalRobustnessDesign, seasonalRobustnessSha256,
} from '../bench/seasonal-robustness.mjs';

const frozenSha256 = '3572c57cee11c38be7016d857601612de07084dd9b5b5c4f358ed7f6c5dd3055';

test('freeze the Gaussian diagnostic design independently of the holdouts', () => {
  assert.equal(seasonalRobustnessSha256, frozenSha256);
  assert.equal(seasonalRobustnessDesign.seed, 0x6178c321);
  assert.equal(seasonalRobustnessDesign.full_trials, 1000);
  assert.equal(seasonalRobustnessDesign.bootstrap_resamples, 2000);
  assert.ok(Object.isFrozen(seasonalRobustnessDesign.spikes[0]));
  assert.ok(Object.isFrozen(seasonalRobustnessDesign.shift.durations));
  assert.throws(() => runSeasonalRobustness({ trials: 0 }), RangeError);
  assert.throws(() => runSeasonalRobustness({ trials: 1001 }), RangeError);
});

test('reproduce paired synthetic rates, counts and series-level intervals', () => {
  const report = runSeasonalRobustness({ trials: 12 });
  assert.deepEqual(report, runSeasonalRobustness({ trials: 12 }));
  assert.equal(report.design_sha256, frozenSha256);
  assert.equal(report.total_independent_windows, 96);
  assert.equal(report.cells.length, 8);
  assert.equal(new Set(report.cells.map(cell => cell.seed)).size, 8);
  assert.equal(new Set(report.cells.map(cell => cell.bootstrap_seed)).size, 8);

  for (const cell of report.cells) {
    const { trials, detector, known_center_scale: oracle, detector_minus_oracle: difference } = cell;
    for (const measured of [detector, oracle]) {
      const { fp, tn } = measured.null_points;
      assert.equal(fp + tn, 48 * trials);
      assert.equal(measured.rates.null_point_fpr.estimate, fp / (48 * trials));
      assert.equal(measured.null_windows.evaluated, trials);
      assert.equal(measured.mixed_points.tp + measured.mixed_points.fn, 2 * trials);
      assert.equal(measured.mixed_points.fp + measured.mixed_points.tn, 46 * trials);
      assert.equal(measured.mixed_points.tp + measured.mixed_points.fp, measured.mixed_points.predicted);
      assert.equal(measured.rates.recall_2_sigma.estimate, measured.injection_hits[0].hits / trials);
      assert.equal(measured.rates.recall_4_sigma.estimate, measured.injection_hits[1].hits / trials);
      for (const change of measured.changes) {
        assert.equal(change.overlap + change.missed, trials);
        assert.ok(change.exact <= change.overlap);
        assert.equal(Object.values(change.onset_delay_histogram).reduce((sum, count) => sum + count, 0), change.overlap);
      }
      for (const { estimate, interval, resamples } of Object.values(measured.rates)) {
        assert.ok(estimate === null || estimate >= 0 && estimate <= 1);
        assert.ok(resamples >= 0 && resamples <= seasonalRobustnessDesign.bootstrap_resamples);
        if (interval) assert.ok(interval[0] >= 0 && interval[0] <= interval[1] && interval[1] <= 1);
      }
    }
    assert.equal(difference.null_point_fpr.estimate, detector.rates.null_point_fpr.estimate - oracle.rates.null_point_fpr.estimate);
    assert.equal(difference.null_point_fpr.resamples, seasonalRobustnessDesign.bootstrap_resamples);
    assert.ok(difference.null_point_fpr.interval[0] <= difference.null_point_fpr.interval[1]);
  }
});

test('the CLI runs the bounded smoke configuration by default', async () => {
  const cwd = fileURLToPath(new URL('../', import.meta.url));
  const { stdout, stderr } = await promisify(execFile)(process.execPath, ['bench/seasonal-robustness.mjs'], { cwd });
  assert.equal(stderr, '');
  const report = JSON.parse(stdout);
  assert.equal(report.mode, 'smoke');
  assert.equal(report.total_independent_windows, 800);
  assert.equal(report.resource_bounds.external_traffic, false);
  assert.ok(Number.isFinite(report.elapsed_ms));
});

test('evaluate reference-only pooling on disjoint seeded windows with unchanged score thresholds', () => {
  assert.equal(seasonalPoolingSha256, 'd24c747895bab9f61a1c10fe1b31e740b0e3d20b32840e0afbbeee7f86708676');
  assert.throws(() => runSeasonalPooling({ split: 'toString' }), RangeError);
  assert.throws(() => runSeasonalPooling({ split: ['development'] }), RangeError);
  const development = runSeasonalPooling({ split: 'development', trials: 8 });
  const confirmation = runSeasonalPooling({ split: 'confirmation', trials: 8 });
  assert.equal(development.reference_design, seasonalRobustnessDesign);
  assert.equal(confirmation.design.reference_design_sha256, frozenSha256);
  assert.equal(confirmation.total_independent_windows, 96);
  assert.deepEqual(confirmation, runSeasonalPooling({ split: 'confirmation', trials: 8 }));
  assert.deepEqual([...new Set(confirmation.cells.map(cell => cell.profile))],
    ['common_scale', 'unequal_scale', 'quantized']);
  const cells = [...development.cells, ...confirmation.cells];
  assert.equal(new Set(cells.map(cell => cell.seed)).size, 24);
  assert.equal(new Set(cells.map(cell => cell.bootstrap_seed)).size, 24);
  assert.ok(cells.some(cell => cell.pooled_minus_detector.null_point_fpr.estimate !== 0));
  for (const { trials, detector, pooled_mad, pooled_minus_detector } of cells) {
    for (const measured of [detector, pooled_mad]) {
      assert.equal(measured.null_points.fp + measured.null_points.tn, trials * 48);
      assert.equal(measured.mixed_points.tp + measured.mixed_points.fn, trials * 2);
    }
    assert.equal(pooled_minus_detector.null_point_fpr.estimate,
      pooled_mad.rates.null_point_fpr.estimate - detector.rates.null_point_fpr.estimate);
    assert.equal(pooled_minus_detector.null_point_fpr.resamples, seasonalRobustnessDesign.bootstrap_resamples);
  }
});
