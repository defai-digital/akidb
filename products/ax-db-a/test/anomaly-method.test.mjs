// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { createSeasonalMadMethod, seasonalMad, validateSeasonalMadMethod } from '../src/anomaly-method.mjs';

const periodAt = offset => `2026-01-${String(offset + 1).padStart(2, '0')}`;
const offsetOf = period => Number(period.slice(8)) - 1;

function fixture(baseline, assessment, season_length, assessed) {
  const method = createSeasonalMadMethod(baseline, assessment, season_length);
  const series = {
    season_length, baseline_buckets: baseline.length, baseline_missing: baseline.filter(x => x === null).length,
    assessment_buckets: assessment.length, assessment_missing: assessment.filter(x => x === null).length,
    assessed, anomalies: [], changes: [],
  };
  return { method, series };
}

function shiftedSeasons() {
  return fixture(Array(16).fill('10').with(1, null), ['12', '13', '14', null, '15', null, '16'], 3, 3);
}

test('report stable defaults and every phase across shifted calendar windows', () => {
  const { method, series } = shiftedSeasons();
  assert.deepEqual(seasonalMad, {
    name: 'seasonal_mad', version: 1, threshold: 3.5, shift_threshold: 2,
    change_window: 3, minimum_deviation: 0, minimum_samples: 5,
  });
  assert.deepEqual(method, { ...seasonalMad, phases: [
    { phase: 0, baseline_samples: 6, assessment_samples: 1 },
    { phase: 1, baseline_samples: 4, assessment_samples: 2 },
    { phase: 2, baseline_samples: 5, assessment_samples: 2 },
  ] });
  const validated = validateSeasonalMadMethod(method, series, offsetOf);
  method.phases[0].baseline_samples = 0;
  assert.equal(validated.phases[0].baseline_samples, 6);
  const emptyPhases = fixture([1, null], [null, 0], 5, 0);
  const empty = validateSeasonalMadMethod(emptyPhases.method, emptyPhases.series, offsetOf);
  assert.deepEqual(empty.phases.map(p => [p.baseline_samples, p.assessment_samples]),
    [[1, 0], [0, 0], [0, 0], [0, 1], [0, 0]]);
});

test('reject altered defaults, noncanonical profiles and totals outside the known phase slots', () => {
  for (const key of Object.keys(seasonalMad)) {
    const { method, series } = shiftedSeasons();
    method[key] = null;
    assert.throws(() => validateSeasonalMadMethod(method, series, offsetOf));
  }
  for (const alter of [
    method => method.phases.pop(),
    method => { [method.phases[0], method.phases[1]] = [method.phases[1], method.phases[0]]; },
    method => { method.phases[0].baseline_samples++; method.phases[1].baseline_samples--; },
    method => { method.phases[2].assessment_samples++; method.phases[0].assessment_samples--; },
    method => { method.phases[1].assessment_samples--; },
    method => { method.phases[0].baseline_samples--; },
  ]) {
    const { method, series } = shiftedSeasons();
    alter(method);
    assert.throws(() => validateSeasonalMadMethod(method, series, offsetOf));
  }
});

test('require the eligible assessed count or explicit pre-scoring termination', () => {
  const { method, series } = shiftedSeasons();
  assert.throws(() => validateSeasonalMadMethod(method, { ...series, assessed: 2 }, offsetOf));
  assert.throws(() => validateSeasonalMadMethod(method, { ...series, assessed: 0 }, offsetOf));
  assert.throws(() => validateSeasonalMadMethod(method, series, offsetOf, { scoringStopped: true }));
  const stopped = fixture(Array(5).fill('5'), ['9007199254740993'], 1, 0);
  assert.equal(validateSeasonalMadMethod(stopped.method, stopped.series, offsetOf,
    { scoringStopped: true }).phases[0].assessment_samples, 1);
});

test('require claimed anomalies to meet the strict threshold and match their exact phase counts', () => {
  const { method, series } = shiftedSeasons();
  const valid = { period: periodAt(1), direction: 'up', baseline_mad: 1, phase_samples: 5, score: 4 };
  series.anomalies = [valid, { ...valid, period: periodAt(2), baseline_mad: 0, phase_samples: 6, score: null }];
  assert.doesNotThrow(() => validateSeasonalMadMethod(method, series, offsetOf));
  for (const change of [
    { period: periodAt(7) }, { phase_samples: 6 }, { score: seasonalMad.threshold }, { score: Infinity },
    { baseline_mad: 0 }, { period: periodAt(0), phase_samples: 4 },
  ]) {
    series.anomalies = [{ ...valid, ...change }];
    assert.throws(() => validateSeasonalMadMethod(method, series, offsetOf));
  }
  series.anomalies = [valid, { ...valid, period: periodAt(2), phase_samples: 6 },
    { ...valid, period: periodAt(5), phase_samples: 6 }];
  assert.throws(() => validateSeasonalMadMethod(method, series, offsetOf));
});

test('require nonoverlapping fixed-length changes supported by eligible phase observations', () => {
  const { method, series } = fixture(Array(10).fill(10), [20, 20, 20, 20, null, 10], 2, 5);
  const valid = { start: periodAt(0), confirmed_at: periodAt(2), direction: 'up' };
  series.changes = [valid];
  assert.doesNotThrow(() => validateSeasonalMadMethod(method, series, offsetOf));
  for (const change of [
    { ...valid, confirmed_at: periodAt(1) },
    { ...valid, confirmed_at: periodAt(3) },
    { ...valid, start: periodAt(4), confirmed_at: periodAt(6) },
  ]) {
    series.changes = [change];
    assert.throws(() => validateSeasonalMadMethod(method, series, offsetOf));
  }
  series.changes = [valid, { ...valid, start: periodAt(2), confirmed_at: periodAt(4) }];
  assert.throws(() => validateSeasonalMadMethod(method, series, offsetOf));
  series.changes = [valid, { ...valid, start: periodAt(3), confirmed_at: periodAt(5) }];
  assert.throws(() => validateSeasonalMadMethod(method, series, offsetOf));
  series.changes = [valid];
  series.anomalies = [{ period: periodAt(1), direction: 'down', baseline_mad: 1, phase_samples: 5, score: -4 }];
  assert.throws(() => validateSeasonalMadMethod(method, series, offsetOf));
});
