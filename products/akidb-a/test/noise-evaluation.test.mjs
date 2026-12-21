// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  checkDisjointSplits, chooseCandidate, evaluate, generateSeries, generateSplit, noiseCandidates,
  noiseEvaluationDesign, noiseEvaluationSha256, runNoiseEvaluation, select, seriesCounts,
} from '../bench/noise-evaluation.mjs';

const frozenSha256 = 'fb85d033763e7c8ea8da0dacaa02cefc75c6936d7fbfdc31450a3473726d5c37';
const seriesPerCondition = noiseEvaluationDesign.seasons.length * noiseEvaluationDesign.history_per_phase.length *
  noiseEvaluationDesign.noise_levels.length * noiseEvaluationDesign.events.length;

test('freeze the design and generate deterministic disjoint splits', () => {
  assert.equal(noiseEvaluationSha256, frozenSha256);
  assert.equal(noiseEvaluationDesign.version, 'akidb-a-noise-evaluation-v1');
  assert.ok(Object.isFrozen(noiseEvaluationDesign));
  assert.ok(Object.isFrozen(noiseEvaluationDesign.noise_levels[0]));
  assert.ok(Object.isFrozen(noiseEvaluationDesign.candidates[0]));
  assert.ok(Object.isFrozen(noiseEvaluationDesign.split_seeds));
  assert.throws(() => generateSplit('toString'), RangeError);
  assert.throws(() => generateSplit('development', { trials: 0 }), RangeError);
  assert.throws(() => generateSplit('development', { trials: noiseEvaluationDesign.full_trials + 1 }), RangeError);

  const noise = noiseEvaluationDesign.noise_levels[0];
  const inputs = { seed: 0x1234abcd, season_length: 7, history_per_phase: 12, noise, event: 'spike' };
  const first = generateSeries(inputs);
  const second = generateSeries(inputs);
  const other = generateSeries({ ...inputs, seed: 0x1234abce });
  assert.equal(first.hash, second.hash);
  assert.deepEqual(first, second);
  assert.notEqual(first.hash, other.hash);
  assert.equal(first.hash, generateSeries({ ...inputs, split: null }).hash);
  assert.ok(first.baseline.every(Number.isInteger));
  assert.ok(first.values.every(Number.isInteger));
  assert.ok(first.baseline.length === 12 * 7);
  assert.ok(first.values.length === noiseEvaluationDesign.assessment_slots);

  const development = generateSplit('development', { trials: 2 });
  const repeat = generateSplit('development', { trials: 2 });
  const holdout = generateSplit('holdout', { trials: 2 });
  assert.deepEqual(development.hashes, repeat.hashes);
  assert.notEqual(development.seed, holdout.seed);
  assert.equal(development.series.length, seriesPerCondition * 2);
  assert.deepEqual([...new Set(development.series.map(series => series.season_length))].sort(),
    [1, 7]);
  assert.deepEqual([...new Set(development.series.map(series => series.history_per_phase))].sort((a, b) => a - b),
    [12, 48]);
  assert.deepEqual([...new Set(development.series.map(series => series.noise))].sort(),
    ['high', 'low', 'medium']);
  assert.deepEqual([...new Set(development.series.map(series => series.event))].sort(),
    ['null', 'shift', 'spike']);
  assert.deepEqual(checkDisjointSplits(development, holdout), {
    development_series: seriesPerCondition * 2, holdout_series: seriesPerCondition * 2,
    distinct_hashes: seriesPerCondition * 4, shared_hashes: 0,
  });

  const shared = development.series[0];
  const overlappingHoldout = {
    ...holdout,
    series: [...holdout.series, shared],
    hashes: [...holdout.hashes, shared.hash],
  };
  assert.throws(() => checkDisjointSplits(development, overlappingHoldout), /both|Duplicate/);
});

test('count point TP, FP and FN on a tiny hand-built case', () => {
  const baseline = Array(12).fill(0);
  const spikeValues = Array(48).fill(0);
  spikeValues[2] = 100;
  spikeValues[4] = 100;
  const spikeSeries = {
    event: 'spike', season_length: 1, history_per_phase: 12, noise: 'low',
    noise_sigma_effect_multiple: 0.1, baseline, values: spikeValues, positive_slots: [2, 3],
  };
  const counted = seriesCounts(spikeSeries, { anomalies: [{ index: 2 }, { index: 4 }], changes: [] });
  assert.deepEqual(counted.counts, {
    point_tp: 1, point_fp: 1, point_fn: 1,
    null_observations: 0, null_false_alarms: 0,
    shift_trials: 0, shift_matched: 0, shift_onset_exact: 0, shift_onset_within_1: 0,
    shift_confirmation_delay_sum: 0,
  });
  assert.deepEqual(counted.delays, []);

  const nullSeries = {
    event: 'null', season_length: 1, history_per_phase: 12, noise: 'low',
    noise_sigma_effect_multiple: 0.1, baseline, values: Array(48).fill(0), positive_slots: [],
  };
  const shiftValues = Array(48).fill(0);
  shiftValues[18] = 100;
  shiftValues[19] = 100;
  shiftValues[20] = 100;
  const shiftSeries = {
    event: 'shift', season_length: 1, history_per_phase: 12, noise: 'low',
    noise_sigma_effect_multiple: 0.1, baseline, values: shiftValues, positive_slots: [],
    shift_start: 18, shift_duration: 6, shift_direction: 'up',
  };

  const lateShift = seriesCounts(shiftSeries, {
    anomalies: [], changes: [{ start: 19, confirmed_at: 21, direction: 'up' }],
  });
  assert.equal(lateShift.counts.shift_trials, 1);
  assert.equal(lateShift.counts.shift_matched, 1);
  assert.equal(lateShift.counts.shift_onset_exact, 0);
  assert.equal(lateShift.counts.shift_onset_within_1, 1);
  assert.equal(lateShift.counts.shift_confirmation_delay_sum, 3);
  assert.deepEqual(lateShift.delays, [3]);
  const unmatchedShift = seriesCounts(shiftSeries, {
    anomalies: [], changes: [{ start: 18, confirmed_at: 20, direction: 'down' }],
  });
  assert.equal(unmatchedShift.counts.shift_trials, 1);
  assert.equal(unmatchedShift.counts.shift_matched, 0);
  assert.deepEqual(unmatchedShift.delays, []);

  const tinySplit = { split: 'development', trials: 1, series: [spikeSeries, nullSeries, shiftSeries] };
  const report = evaluate(tinySplit, {});
  assert.equal(report.series_count, 3);
  assert.equal(report.overall.counts.point_tp, 1);
  assert.equal(report.overall.counts.point_fp, 1);
  assert.equal(report.overall.counts.point_fn, 1);
  assert.equal(report.overall.counts.null_observations, 48);
  assert.equal(report.overall.counts.null_false_alarms, 0);
  assert.equal(report.overall.metrics.point_precision, 0.5);
  assert.equal(report.overall.metrics.point_recall, 0.5);
  assert.equal(report.overall.counts.shift_trials, 1);
  assert.equal(report.overall.counts.shift_matched, 1);
  assert.equal(report.overall.counts.shift_onset_exact, 1);
  assert.equal(report.overall.counts.shift_onset_within_1, 1);
  assert.equal(report.overall.counts.shift_confirmation_delay_sum, 2);
  assert.equal(report.overall.metrics.shift_confirmation_delay_mean, 2);
  assert.deepEqual(report.overall.confirmation_delay_histogram, { 2: 1 });
  const cell = report.cells.find(entry => entry.noise === 'low' && entry.history_per_phase === 12);
  assert.equal(cell.series_count, 3);
  assert.equal(cell.counts.point_tp, 1);
  assert.equal(cell.metrics.point_precision, 0.5);
});

test('selection maximizes development recall subject to the precision floor', () => {
  const entry = (name, point_precision, point_recall) => ({
    candidate: { name },
    development: { in_scope: { metrics: { point_precision, point_recall } } },
  });
  const evaluated = [
    entry('below-floor', 0.84, 0.99),
    entry('best-recall', 0.86, 0.7),
    entry('higher-precision-tie', 0.95, 0.7),
    entry('lower-recall', 0.9, 0.6),
  ];
  const choice = chooseCandidate(evaluated, { minimumPrecision: 0.85 });
  assert.equal(choice.selected.name, 'higher-precision-tie');
  assert.equal(choice.point_precision, 0.95);
  assert.equal(choice.point_recall, 0.7);
  assert.equal(chooseCandidate([entry('none-qualifies', 0.5, 0.9)]).selected, null);
});

test('selection never reads holdout', () => {
  const development = generateSplit('development', { trials: 1 });
  const holdout = generateSplit('holdout', { trials: 1 });
  const poisonedHoldout = {
    ...holdout,
    series: holdout.series.map(series => ({ ...series, values: ['not-a-number'] })),
  };
  assert.throws(() => evaluate(poisonedHoldout, {}));

  const fromDevelopmentOnly = select(noiseCandidates, development);
  const withPoisonedHoldout = select(noiseCandidates, { development, holdout: poisonedHoldout });
  assert.deepEqual(withPoisonedHoldout.selected, fromDevelopmentOnly.selected);
  assert.deepEqual(
    withPoisonedHoldout.evaluated.map(entry => [entry.candidate.name, entry.development.overall.counts]),
    fromDevelopmentOnly.evaluated.map(entry => [entry.candidate.name, entry.development.overall.counts]),
  );
  assert.ok(withPoisonedHoldout.evaluated.every(entry => entry.development.split === 'development'));

  const forbiddenHoldout = new Proxy({}, {
    get() { throw new Error('holdout was read during selection'); },
    has() { throw new Error('holdout was read during selection'); },
    ownKeys() { throw new Error('holdout was read during selection'); },
  });
  assert.doesNotThrow(() => select(noiseCandidates, { development, holdout: forbiddenHoldout }));
  assert.throws(() => select(noiseCandidates, 'holdout'), RangeError);
  assert.throws(() => select(noiseCandidates, holdout), RangeError);
  assert.throws(() => select(noiseCandidates, { ...development,
    series: [...development.series, holdout.series[0]] }), RangeError);
});

test('the harness evaluates the selected choice on holdout after development selection', () => {
  const report = runNoiseEvaluation({ trials: 1 });
  assert.equal(report.mode, 'custom');
  assert.equal(report.disjoint_check.shared_hashes, 0);
  assert.equal(report.development.series_count, seriesPerCondition);
  assert.equal(report.holdout.series_count, seriesPerCondition);
  assert.deepEqual(report.selection.selected, report.selected_candidate);
  assert.deepEqual(report.holdout.detector_options,
    Object.fromEntries(['method', 'point_alpha', 'threshold', 'shift_threshold', 'change_window', 'minimum_deviation']
      .filter(key => report.evaluated_candidate[key] !== undefined)
      .map(key => [key, report.evaluated_candidate[key]])));
  // The targets apply to the in-scope series; all noise levels are reported too.
  assert.equal(report.targets.holdout.precision, report.holdout.in_scope.metrics.point_precision);
  assert.equal(report.targets.holdout.recall, report.holdout.in_scope.metrics.point_recall);
  assert.equal(report.targets.holdout_all_noise_levels.recall, report.holdout.overall.metrics.point_recall);
  assert.equal(report.targets.scope.minimum_effect_sigmas, 4);
  assert.ok(report.holdout.in_scope.series_count < report.holdout.series_count);
});

test('the release check refuses the smoke split', async () => {
  const cwd = fileURLToPath(new URL('../', import.meta.url));
  await assert.rejects(promisify(execFile)(process.execPath,
    ['bench/noise-evaluation.mjs', '--smoke', '--require-targets'], { cwd, timeout: 20000 }),
  { code: 2, stderr: /needs the full evaluation/ });
});

test('the CLI runs --smoke under 20 seconds with documented JSON keys', async () => {
  const cwd = fileURLToPath(new URL('../', import.meta.url));
  const start = performance.now();
  const { stdout, stderr } = await promisify(execFile)(process.execPath,
    ['bench/noise-evaluation.mjs', '--smoke'], { cwd, timeout: 20000 });
  const elapsed = performance.now() - start;
  assert.equal(stderr, '');
  assert.ok(elapsed < 20000, `smoke run took ${elapsed}ms`);
  const report = JSON.parse(stdout);
  assert.equal(report.format, 'akidb-a-noise-evaluation-report-v3');
  assert.deepEqual(report.candidates.slice(0, -1), noiseEvaluationDesign.candidates);
  assert.deepEqual(report.candidates.at(-1), {
    name: 'pooled-t', method: 'seasonal_pooled_t', point_alpha: 0.0027,
    shift_threshold: 2, change_window: 3, minimum_deviation: 0,
  });
  assert.equal(report.candidates_sha256, 'de54a3ce3d17747bc9d41a5150be2e5bb64343b9c0c5b26d8e19f515e01f91c9');
  assert.equal(report.resource_bounds.development_detector_calls, report.candidates.length * report.development.series_count);
  assert.equal(report.resource_bounds.holdout_detector_calls, report.holdout.series_count);
  assert.equal(report.design_version, noiseEvaluationDesign.version);
  assert.equal(report.design_sha256, frozenSha256);
  assert.equal(report.mode, 'smoke');
  assert.equal(report.trials, noiseEvaluationDesign.smoke_trials);
  assert.equal(report.node, process.version);
  assert.ok(Number.isFinite(report.elapsed_ms));
  assert.equal(report.disjoint_check.shared_hashes, 0);
  assert.equal(report.disjoint_check.development_series, seriesPerCondition * noiseEvaluationDesign.smoke_trials);
  assert.equal(report.disjoint_check.holdout_series, seriesPerCondition * noiseEvaluationDesign.smoke_trials);
  assert.equal(report.design.version, 'akidb-a-noise-evaluation-v1');

  for (const splitName of ['development', 'holdout']) {
    const table = report[splitName];
    assert.equal(table.series_count, seriesPerCondition * noiseEvaluationDesign.smoke_trials);
    assert.equal(table.cells.length, noiseEvaluationDesign.noise_levels.length *
      noiseEvaluationDesign.history_per_phase.length);
    for (const cell of table.cells) {
      assert.equal(typeof cell.noise, 'string');
      assert.equal(typeof cell.history_per_phase, 'number');
      for (const key of ['point_tp', 'point_fp', 'point_fn', 'null_observations', 'null_false_alarms',
        'shift_trials', 'shift_matched', 'shift_onset_exact', 'shift_onset_within_1',
        'shift_confirmation_delay_sum']) {
        assert.ok(Number.isSafeInteger(cell.counts[key]), `${key} must be an integer`);
      }
      const predicted = cell.counts.point_tp + cell.counts.point_fp;
      const positives = cell.counts.point_tp + cell.counts.point_fn;
      assert.equal(cell.metrics.point_precision, predicted ? cell.counts.point_tp / predicted : null);
      assert.equal(cell.metrics.point_recall, positives ? cell.counts.point_tp / positives : null);
      assert.equal(cell.metrics.false_alarms_per_100_null, cell.counts.null_observations
        ? 100 * cell.counts.null_false_alarms / cell.counts.null_observations : null);
      assert.equal(cell.metrics.shift_onset_exact_rate, cell.counts.shift_trials
        ? cell.counts.shift_onset_exact / cell.counts.shift_trials : null);
      assert.equal(cell.metrics.shift_onset_within_1_rate, cell.counts.shift_trials
        ? cell.counts.shift_onset_within_1 / cell.counts.shift_trials : null);
      assert.equal(cell.metrics.shift_confirmation_delay_mean, cell.counts.shift_matched
        ? cell.counts.shift_confirmation_delay_sum / cell.counts.shift_matched : null);
      assert.equal(typeof cell.confirmation_delay_histogram, 'object');
    }
    assert.ok(table.overall);
    assert.ok(table.overall.counts);
    assert.ok(table.overall.metrics);
  }
  assert.ok('selected_candidate' in report);
  assert.ok(report.selected_candidate === null || typeof report.selected_candidate.name === 'string');
  assert.equal(typeof report.selection.criterion, 'string');
  assert.ok(Array.isArray(report.selection.evaluated));
  assert.equal(typeof report.targets.holdout.precision, 'number');
  assert.equal(typeof report.targets.holdout.recall, 'number');
  assert.equal(typeof report.targets.holdout.precision_met, 'boolean');
  assert.equal(typeof report.targets.holdout.recall_met, 'boolean');
  assert.equal(typeof report.targets.holdout.met, 'boolean');
  assert.equal(report.targets.precision, 0.85);
  assert.equal(report.targets.recall, 0.8);
});

test('an oracle with the true level and noise cannot reach 80% recall at 85% precision', async () => {
  const { oracleBound } = await import('../bench/noise-oracle-bound.mjs');
  const { noiseEvaluationDesign } = await import('../bench/noise-evaluation.mjs');
  const bound = oracleBound();
  assert.equal(bound.recall_target_reachable, false);
  assert.ok(bound.shared_cutoff.precision >= 0.85);
  assert.ok(Math.abs(bound.shared_cutoff.recall - 0.6618) < 0.001);
  const [low, medium, high] = bound.per_level;
  assert.ok(low.best_recall_at_precision > 0.99 && medium.best_recall_at_precision > 0.85);
  assert.ok(high.best_recall_at_precision < 0.05);
  // Without the 2-sigma level the same target is reachable.
  const easier = { ...noiseEvaluationDesign, noise_levels: noiseEvaluationDesign.noise_levels.slice(0, 2) };
  assert.equal(oracleBound(easier).recall_target_reachable, true);
});
