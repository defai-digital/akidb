// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { backtestForecast } from 'akidb-a';

const rejects = (operation, code = 'INVALID_REQUEST') =>
  assert.throws(operation, { name: 'AnalysisError', code });

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

test('linear series: drift is exact and beats naive', () => {
  const values = [2, 5, 8, 11, 14, 17, 20, 23, 26, 29];
  const result = backtestForecast({ values });
  assert.equal(result.version, 1);
  assert.equal(result.method, 'rolling_origin_backtest');
  assert.equal(result.horizon, 1);
  assert.equal(result.season_length, 1);
  assert.equal(result.origins, 2);
  assert.equal(result.coverage, 0.9);
  assert.equal(result.leakage_check, 'passed');
  assert.equal(result.interpretation, 'association');
  assert.deepEqual(result.methods.map(method => method.name), ['naive', 'drift']);
  assert.ok(result.warnings.includes('FORECAST_NOT_CAUSAL'));
  assert.ok(result.warnings.includes('SEASONAL_METHODS_OMITTED'));

  const naive = result.methods[0];
  const drift = result.methods[1];
  assert.deepEqual(naive.steps, [{ step: 1, n: 2, mae: 3, rmse: 3, mase: 1 }]);
  assert.deepEqual(drift.steps, [{ step: 1, n: 2, mae: 0, rmse: 0, mase: 0 }]);
  assert.equal(naive.mean_mase, 1);
  assert.equal(drift.mean_mase, 0);
  assert.deepEqual(result.best, { name: 'drift', mean_mase: 0 });
  assert.equal(drift.forecast[0].point, 32);
  assert.equal(drift.forecast[0].lower, null);
  assert.equal(drift.forecast[0].upper, null);
  assert.deepEqual(drift.interval_coverage[0], { step: 1, n: 0, observed: null });
});

test('pure weekly pattern: seasonal_naive has zero error and wins', () => {
  const values = Array.from({ length: 28 }, (_, index) => index % 7);
  const result = backtestForecast({ values, season_length: 7 });
  assert.equal(result.season_length, 7);
  assert.equal(result.origins, 14);
  assert.deepEqual(result.methods.map(method => method.name),
    ['naive', 'seasonal_naive', 'drift', 'seasonal_mean']);
  const seasonalNaive = result.methods.find(method => method.name === 'seasonal_naive');
  const naive = result.methods.find(method => method.name === 'naive');
  assert.deepEqual(seasonalNaive.steps, [{ step: 1, n: 14, mae: 0, rmse: 0, mase: null }]);
  assert.ok(naive.steps[0].mae > 0);
  // A perfectly periodic pattern gives an in-sample seasonal-naive scale of
  // zero, so MASE is withheld and the ranking falls back to mean absolute error.
  assert.ok(result.warnings.includes('ZERO_MASE_SCALE'));
  assert.equal(result.best?.name, 'seasonal_naive');
  assert.equal(result.best?.mean_mase, null);
  assert.equal(result.leakage_check, 'passed');
});

test('constant series: zero MASE scale is skipped with a warning', () => {
  const result = backtestForecast({ values: new Array(12).fill(5) });
  assert.ok(result.warnings.includes('ZERO_MASE_SCALE'));
  assert.ok(result.warnings.includes('FORECAST_NOT_CAUSAL'));
  for (const method of result.methods) {
    assert.equal(method.steps[0].n, 4);
    assert.equal(method.steps[0].mae, 0);
    assert.equal(method.steps[0].rmse, 0);
    assert.equal(method.steps[0].mase, null);
    assert.equal(method.mean_mase, null);
    assert.equal(method.forecast[0].point, 5);
  }
  assert.deepEqual(result.best, { name: 'naive', mean_mase: null });
});

test('validation: enforce lengths, bounds, methods, fields and finite numbers', () => {
  const base = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  rejects(() => backtestForecast({ values: base.slice(0, 7) }));
  rejects(() => backtestForecast({ values: new Array(3661).fill(1) }));
  assert.doesNotThrow(() => backtestForecast({ values: new Array(8).fill(1), min_train: 2, horizon: 1 }));
  assert.doesNotThrow(() => backtestForecast({ values: new Array(3660).fill(1), min_train: 2, horizon: 1 }));

  rejects(() => backtestForecast({ values: base, horizon: 0 }));
  rejects(() => backtestForecast({ values: base, horizon: 367 }));
  rejects(() => backtestForecast({ values: base, horizon: 1.5 }));
  rejects(() => backtestForecast({ values: base, season_length: 0 }));
  rejects(() => backtestForecast({ values: base, season_length: 367 }));
  rejects(() => backtestForecast({ values: base, season_length: 2.5 }));
  rejects(() => backtestForecast({ values: base, season_length: 1, methods: ['seasonal_naive'] }));
  rejects(() => backtestForecast({ values: base, season_length: 1, methods: ['naive', 'seasonal_mean'] }));
  rejects(() => backtestForecast({ values: base, methods: ['unknown'] }));
  rejects(() => backtestForecast({ values: base, methods: ['naive', 'naive'] }));
  rejects(() => backtestForecast({ values: base, methods: [] }));

  rejects(() => backtestForecast({ values: base, min_train: 1 }));
  rejects(() => backtestForecast({ values: base, min_train: 2.5 }));
  rejects(() => backtestForecast({ values: base, min_train: 8, horizon: 3 }));
  rejects(() => backtestForecast({ values: base, season_length: 2, min_train: 1, horizon: 1 }));
  rejects(() => backtestForecast({ values: base, extra: true }));
  rejects(() => backtestForecast({ values: base, interval: { coverage: 0.85 } }));
  rejects(() => backtestForecast({ values: base, interval: { coverage: 0.9, extra: true } }));
  rejects(() => backtestForecast({ values: base, interval: null }));
  rejects(() => backtestForecast({ values: [1, 2, 3, 4, 5, 6, 7, Number.NaN] }));
  rejects(() => backtestForecast({ values: [1, 2, 3, 4, 5, 6, 7, Infinity] }));
  rejects(() => backtestForecast({ values: [1, 2, 3, 4, 5, 6, 7, -Infinity] }));
  rejects(() => backtestForecast({ values: [1, 2, 3, 4, 5, 6, 7, '8'] }));
  rejects(() => backtestForecast({ values: [1, 2, 3, 4, 5, 6, 7, Number.MAX_SAFE_INTEGER + 1] }));
  const sparse = new Array(10).fill(1);
  delete sparse[5];
  rejects(() => backtestForecast({ values: sparse }));

  const explicit = backtestForecast({ values: base, season_length: 1, methods: ['naive'] });
  assert.ok(!explicit.warnings.includes('SEASONAL_METHODS_OMITTED'));
  assert.deepEqual(explicit.methods.map(method => method.name), ['naive']);
});

test('leakage: mutating a suffix cannot change earlier one-step scores', () => {
  const original = Array.from({ length: 80 }, (_, index) =>
    Math.sin(index / 5) * 10 + index / 4 + (index % 4) * 2);
  const mutated = original.slice();
  for (let index = 51; index < mutated.length; index++) mutated[index] += 500 + index;
  const options = { horizon: 30, season_length: 4, min_train: 12 };
  const first = backtestForecast({ values: original, ...options });
  const second = backtestForecast({ values: mutated, ...options });
  // With horizon 30 and 80 points, the last origin is 50. Every step-1 target
  // is at or before index 50, and every training prefix ends at or before 50.
  for (const method of first.methods) {
    const other = second.methods.find(item => item.name === method.name);
    assert.deepEqual(method.steps[0], other.steps[0]);
  }
  assert.notDeepEqual(first.methods[0].forecast, second.methods[0].forecast);
  assert.equal(first.leakage_check, 'passed');
  assert.equal(second.leakage_check, 'passed');
});

test('intervals: random walk coverage is near nominal and bounds wrap the point', () => {
  const rng = mulberry32(42);
  const values = [100];
  for (let index = 1; index < 600; index++) {
    values.push(values[index - 1] + (rng() - 0.5) * 4);
  }
  const result = backtestForecast({ values, horizon: 1, interval: { coverage: 0.8 } });
  assert.equal(result.coverage, 0.8);
  const naive = result.methods.find(method => method.name === 'naive');
  const coverage = naive.interval_coverage[0];
  assert.ok(coverage.n > 500);
  assert.ok(Math.abs(coverage.observed - 0.8) <= 0.1, `observed coverage ${coverage.observed}`);
  for (const method of result.methods) {
    const interval = method.forecast[0];
    assert.equal(typeof interval.point, 'number');
    assert.equal(typeof interval.lower, 'number');
    assert.equal(typeof interval.upper, 'number');
    assert.ok(interval.lower <= interval.point);
    assert.ok(interval.point <= interval.upper);
  }
});

test('gaps: nulls are skipped in targets and training and seasonal_naive steps back', () => {
  const weekly = [3, 10, 20, 30, 7, 11, 21, 31, null, 12, 22, 32];
  const result = backtestForecast({ values: weekly, season_length: 4, methods: ['seasonal_naive'] });
  const seasonal = result.methods[0];
  assert.equal(seasonal.steps[0].n, 3);
  assert.equal(seasonal.steps[0].mae, 1);
  assert.equal(seasonal.forecast[0].point, 7);

  const gapped = [0, 1, 2, null, 4, 5, 6, 7, null, 10];
  const backtest = backtestForecast({ values: gapped, methods: ['naive', 'drift'] });
  const naive = backtest.methods[0];
  const drift = backtest.methods[1];
  assert.equal(naive.steps[0].n, 1);
  assert.equal(naive.steps[0].mae, 3);
  assert.ok(Math.abs(naive.steps[0].mase - 3 / (7 / 6)) < 1e-12);
  assert.equal(drift.steps[0].n, 1);
  // Slope 1 by position from 0 at index 0 to 7 at index 7; index 9 gives 9.
  assert.equal(drift.steps[0].mae, 1);

  const trailing = [1, 2, 3, 4, 5, 6, 7, 8, 9, null];
  const lastNull = backtestForecast({ values: trailing, methods: ['naive'] });
  assert.equal(lastNull.methods[0].steps[0].n, 1);
  assert.equal(lastNull.methods[0].steps[0].mae, 1);
  assert.equal(lastNull.methods[0].forecast[0].point, 9);
});

test('independent reference: recompute naive MAE and MASE with a plain loop', () => {
  const values = [
    4, 7, 2, 9, null, 3, 8, 1, 6, 5,
    2, 8, 4, null, 7, 3, 9, 1, 5, 6,
    8, 2, 7, 4, 1, null, 9, 3, 6, 5,
  ];
  const minTrain = 8;
  const result = backtestForecast({ values, horizon: 1, min_train: minTrain, methods: ['naive'] });
  const observed = result.methods[0].steps[0];

  let n = 0;
  let absoluteSum = 0;
  let maseSum = 0;
  let maseCount = 0;
  for (let origin = minTrain; origin <= values.length - 1; origin++) {
    let last = null;
    for (let index = 0; index < origin; index++) {
      if (values[index] !== null) last = values[index];
    }
    const target = values[origin];
    if (target === null || last === null) continue;
    n++;
    const error = Math.abs(target - last);
    absoluteSum += error;

    let previous = null;
    let scaleSum = 0;
    let scaleCount = 0;
    for (let index = 0; index < origin; index++) {
      const value = values[index];
      if (value === null) continue;
      if (previous !== null) {
        scaleSum += Math.abs(value - previous);
        scaleCount++;
      }
      previous = value;
    }
    let scale = 0;
    if (scaleCount > 0) scale = scaleSum / scaleCount;
    if (scale !== 0) {
      maseSum += error / scale;
      maseCount++;
    }
  }
  const expectedMae = absoluteSum / n;
  const expectedMase = maseSum / maseCount;
  assert.equal(observed.n, n);
  assert.ok(Math.abs(observed.mae - expectedMae) < 1e-12);
  assert.ok(Math.abs(observed.mase - expectedMase) < 1e-12);
  assert.ok(Math.abs(result.methods[0].mean_mase - expectedMase) < 1e-12);
});

test('drift measures its slope and reach by position across gaps', () => {
  // y = 3t, with gaps at 4 and at the end of the training data.
  const values = [0, 3, 6, 9, null, 15, 18, 21, 24, 27, null, 33];
  const result = backtestForecast({ values, methods: ['drift'], min_train: 8 });
  const [drift] = result.methods;
  for (const step of drift.steps) assert.equal(step.mae, 0);
  // The final forecast is position 12, two positions after the last value.
  assert.equal(drift.forecast[0].point, 36);
});

test('an ordinary long series checks interval coverage without a warning', () => {
  let state = 7;
  const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
  const values = Array.from({ length: 200 }, (_, i) => Math.round(100 + i * 0.5 + 20 * random()));
  const result = backtestForecast({ values, methods: ['naive'] });
  assert.ok(!result.warnings.includes('INSUFFICIENT_INTERVAL_ERRORS'));
  assert.ok(result.methods[0].interval_coverage[0].n > 150);
});
