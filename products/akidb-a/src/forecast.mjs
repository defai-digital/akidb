// Licensed under the Apache License, Version 2.0.

import { check, fields, names, positive } from './contract.mjs';
import { finite, list, numeric } from './series.mjs';

const methodNames = ['naive', 'seasonal_naive', 'drift', 'seasonal_mean'];
const seasonalMethods = ['seasonal_naive', 'seasonal_mean'];
const coveragePercent = new Map([[0.8, 80], [0.9, 90], [0.95, 95]]);
const minLength = 8;
const maxLength = 3660;
const maxHorizon = 366;
const maxSeasonLength = 366;
const minIntervalErrors = 10;

function accumulate(holder, value, sumKey, compensationKey) {
  const adjusted = value - holder[compensationKey];
  const next = holder[sumKey] + adjusted;
  holder[compensationKey] = (next - holder[sumKey]) - adjusted;
  holder[sumKey] = next;
}

function average(values) {
  const holder = { sum: 0, compensation: 0 };
  for (const value of values) accumulate(holder, value, 'sum', 'compensation');
  return holder.sum / values.length;
}

// Fit only the training prefix handed to this function. No forecast method
// receives the full series or can observe a position at or after its origin.
function summarize(train, seasonLength) {
  const state = {
    seasonLength, count: 0, first: null, last: null, firstIndex: -1, lastIndex: -1,
    phaseSum: new Array(seasonLength).fill(0),
    phaseCompensation: new Array(seasonLength).fill(0),
    phaseCount: new Int32Array(seasonLength),
    phaseLast: new Array(seasonLength).fill(null),
    phasePrevious: new Array(seasonLength).fill(null),
    diffSum: 0, diffCompensation: 0, pairs: 0,
  };
  for (let index = 0; index < train.length; index++) {
    const value = train[index];
    if (value === null) continue;
    const phase = index % seasonLength;
    if (state.count === 0) {
      state.first = value;
      state.firstIndex = index;
    }
    state.count++;
    state.last = value;
    state.lastIndex = index;

    const sum = state.phaseSum[phase];
    const adjusted = value - state.phaseCompensation[phase];
    const next = sum + adjusted;
    state.phaseCompensation[phase] = (next - sum) - adjusted;
    state.phaseSum[phase] = next;
    state.phaseCount[phase]++;
    state.phaseLast[phase] = value;

    const previous = state.phasePrevious[phase];
    if (previous !== null) {
      accumulate(state, Math.abs(value - previous), 'diffSum', 'diffCompensation');
      state.pairs++;
    }
    state.phasePrevious[phase] = value;
  }
  return state;
}

function pointFor(method, state, targetIndex, step) {
  if (method === 'naive') return state.count ? state.last : null;
  const phase = targetIndex % state.seasonLength;
  if (method === 'seasonal_naive') {
    return state.phaseCount[phase] ? state.phaseLast[phase] : null;
  }
  if (method === 'drift') {
    // The slope and the distance ahead use positions, so a gap neither
    // steepens the line nor shortens the extrapolation.
    if (state.count < 2) return null;
    const ahead = targetIndex - state.lastIndex;
    return state.last + (ahead * (state.last - state.first)) / (state.lastIndex - state.firstIndex);
  }
  return state.phaseCount[phase] ? state.phaseSum[phase] / state.phaseCount[phase] : null;
}

function pointsAt(series, origin, seasonLength, horizon, selected) {
  const train = series.slice(0, origin);
  const state = summarize(train, seasonLength);
  return selected.map(method => {
    const points = [];
    for (let step = 1; step <= horizon; step++) {
      const point = pointFor(method, state, origin + step - 1, step);
      points.push(point === null ? null : finite(point));
    }
    return points;
  });
}

function sortedErrors(errors) {
  const values = [];
  for (const error of errors) {
    if (!Number.isNaN(error)) values.push(error);
  }
  values.sort((left, right) => left - right);
  return values;
}

function nearestRank(sorted, coverage) {
  if (!sorted.length) return null;
  const rank = Math.floor((coveragePercent.get(coverage) * sorted.length + 99) / 100);
  return sorted[rank - 1];
}

// Nearest-rank quantile over a growing prefix of earlier errors. A Fenwick
// tree keeps each query logarithmic while origins advance one at a time.
function coverageFor(errors, sorted, step, coverage, warnings) {
  const unique = [];
  for (const value of sorted) {
    if (!unique.length || unique[unique.length - 1] !== value) unique.push(value);
  }
  const rankOf = new Map();
  unique.forEach((value, index) => rankOf.set(value, index + 1));
  const tree = new Int32Array(unique.length + 1);
  const add = position => {
    for (let index = position; index < tree.length; index += index & -index) tree[index]++;
  };
  let topBit = 1;
  while ((topBit << 1) < tree.length) topBit <<= 1;
  const select = k => {
    let index = 0;
    for (let bit = topBit; bit; bit >>= 1) {
      const next = index + bit;
      if (next < tree.length && tree[next] < k) {
        index = next;
        k -= tree[next];
      }
    }
    return unique[index];
  };

  let available = 0;
  let checks = 0;
  let hits = 0;
  for (let originIndex = 0; originIndex < errors.length; originIndex++) {
    const eligible = originIndex - step;
    if (eligible >= 0 && !Number.isNaN(errors[eligible])) {
      add(rankOf.get(errors[eligible]));
      available++;
    }
    const error = errors[originIndex];
    if (Number.isNaN(error)) continue;
    // Early origins lack enough earlier errors; they are not checked.
    if (available < minIntervalErrors) continue;
    const rank = Math.floor((coveragePercent.get(coverage) * available + 99) / 100);
    const bound = select(rank);
    checks++;
    if (error <= bound) hits++;
  }
  if (!checks) warnings.add('INSUFFICIENT_INTERVAL_ERRORS');
  return { step, n: checks, observed: checks ? finite(hits / checks) : null };
}

function equalPoints(left, right) {
  if (left.length !== right.length) return false;
  for (let method = 0; method < left.length; method++) {
    const a = left[method];
    const b = right[method];
    if (a.length !== b.length) return false;
    for (let step = 0; step < a.length; step++) {
      if (!Object.is(a[step], b[step])) return false;
    }
  }
  return true;
}

/**
 * Compare rolling-origin forecasts against naive and seasonal baselines.
 * The function reads no data and depends only on the supplied series.
 */
export function backtestForecast(input) {
  fields(input, ['values'], ['horizon', 'season_length', 'methods', 'min_train', 'interval']);
  const { horizon = 1, season_length = 1, methods, min_train, interval } = { ...input };
  check(positive(horizon) && horizon <= maxHorizon);
  check(positive(season_length) && season_length <= maxSeasonLength);
  check(Array.isArray(input.values) && input.values.length >= minLength &&
    input.values.length <= maxLength);
  const values = list(input.values, maxLength).map(numeric);

  const warnings = new Set();
  let selected;
  if (methods !== undefined) {
    const requested = names(methods, methodNames, 'INVALID_REQUEST');
    check(requested.length > 0);
    check(season_length >= 2 || requested.every(name => !seasonalMethods.includes(name)));
    selected = requested;
  } else {
    selected = season_length >= 2 ? [...methodNames]
      : methodNames.filter(name => !seasonalMethods.includes(name));
    if (season_length < 2) warnings.add('SEASONAL_METHODS_OMITTED');
  }

  const training = min_train === undefined ? Math.max(2 * season_length, 8) : min_train;
  check(positive(training) && training >= 2);
  // contract.mjs has no INSUFFICIENT_DATA code; undersized series violate the
  // minimum history needed for one rolling origin.
  check(values.length >= training + horizon);

  let coverage = 0.9;
  if (interval !== undefined) {
    fields(interval, ['coverage']);
    coverage = interval.coverage;
  }
  check(coveragePercent.has(coverage));

  const originCount = values.length - horizon - training + 1;
  const stats = selected.map(() => Array.from({ length: horizon }, () => ({
    n: 0, absolute: 0, absoluteCompensation: 0,
    square: 0, squareCompensation: 0,
    mase: 0, maseCompensation: 0, maseN: 0,
  })));
  const errors = selected.map(() => Array.from({ length: horizon }, () => {
    const column = new Float64Array(originCount);
    column.fill(Number.NaN);
    return column;
  }));

  for (let originIndex = 0; originIndex < originCount; originIndex++) {
    const origin = training + originIndex;
    const train = values.slice(0, origin);
    const state = summarize(train, season_length);
    const scale = state.pairs > 0 ? state.diffSum / state.pairs : null;
    if (scale === 0) warnings.add('ZERO_MASE_SCALE');
    else if (scale === null) warnings.add('INSUFFICIENT_MASE_SCALE');

    for (let stepIndex = 0; stepIndex < horizon; stepIndex++) {
      const targetIndex = origin + stepIndex;
      const target = values[targetIndex];
      if (target === null) continue;
      const step = stepIndex + 1;
      for (let methodIndex = 0; methodIndex < selected.length; methodIndex++) {
        const point = pointFor(selected[methodIndex], state, targetIndex, step);
        if (point === null) continue;
        const error = Math.abs(target - point);
        const entry = stats[methodIndex][stepIndex];
        entry.n++;
        accumulate(entry, error, 'absolute', 'absoluteCompensation');
        accumulate(entry, error * error, 'square', 'squareCompensation');
        if (scale !== null && scale > 0) {
          const scaled = error / scale;
          if (Number.isFinite(scaled)) {
            entry.maseN++;
            accumulate(entry, scaled, 'mase', 'maseCompensation');
          }
        }
        errors[methodIndex][stepIndex][originIndex] = error;
      }
    }
  }

  const finalOrigin = values.length;
  const finalPoints = pointsAt(values, finalOrigin, season_length, horizon, selected);
  const ranked = selected.map((name, methodIndex) => {
    const steps = [];
    const forecast = [];
    const interval_coverage = [];
    for (let stepIndex = 0; stepIndex < horizon; stepIndex++) {
      const step = stepIndex + 1;
      const entry = stats[methodIndex][stepIndex];
      const n = entry.n;
      steps.push({
        step,
        n,
        mae: n ? finite(entry.absolute / n) : null,
        rmse: n ? finite(Math.sqrt(entry.square / n)) : null,
        mase: entry.maseN ? finite(entry.mase / entry.maseN) : null,
      });

      const sorted = sortedErrors(errors[methodIndex][stepIndex]);
      const point = finalPoints[methodIndex][stepIndex];
      let margin = null;
      if (sorted.length >= minIntervalErrors) margin = nearestRank(sorted, coverage);
      else warnings.add('INSUFFICIENT_INTERVAL_ERRORS');
      forecast.push({
        step,
        point,
        lower: point !== null && margin !== null ? finite(point - margin) : null,
        upper: point !== null && margin !== null ? finite(point + margin) : null,
      });
      interval_coverage.push(coverageFor(errors[methodIndex][stepIndex], sorted, step, coverage, warnings));
    }
    const maseValues = steps.map(item => item.mase).filter(value => value !== null);
    const maeValues = steps.map(item => item.mae).filter(value => value !== null);
    const report = {
      name,
      steps,
      mean_mase: maseValues.length ? finite(average(maseValues)) : null,
      forecast,
      interval_coverage,
    };
    return { report, mean_mae: maeValues.length ? average(maeValues) : null };
  });

  const methodsOutput = ranked.map(item => item.report);
  let best = null;
  let bestValue = null;
  const rankedByMase = ranked.some(item => item.report.mean_mase !== null);
  for (const item of ranked) {
    const value = rankedByMase ? item.report.mean_mase : item.mean_mae;
    if (value === null) continue;
    if (best === null || value < bestValue) {
      best = item.report;
      bestValue = value;
    }
  }
  const bestOutput = best === null ? null : { name: best.name, mean_mase: best.mean_mase };

  // Recompute with NaN sentinels after each checked origin. The methods never
  // see those values because each receives only values.slice(0, origin).
  for (const origin of [...new Set([training, values.length - horizon, finalOrigin])]) {
    const masked = values.slice();
    for (let index = origin; index < masked.length; index++) masked[index] = Number.NaN;
    const original = pointsAt(values, origin, season_length, horizon, selected);
    const recomputed = pointsAt(masked, origin, season_length, horizon, selected);
    check(equalPoints(original, recomputed), 'INVALID_RESULT');
  }

  warnings.add('FORECAST_NOT_CAUSAL');
  return {
    version: 1,
    method: 'rolling_origin_backtest',
    horizon,
    season_length,
    origins: originCount,
    coverage,
    methods: methodsOutput,
    best: bestOutput,
    leakage_check: 'passed',
    warnings: [...warnings],
    interpretation: 'association',
  };
}
