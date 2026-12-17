// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateSeasonalTrend } from '../src/trend.mjs';

test('match an independently calculated median with gaps and an even pair count', async () => {
  const values = [20, null, 22, 17, 26, null, 30];
  // The ten exact slopes sort as -5, -1, 1, 3/2, 5/3, 2, 2, 2, 13/3, 9.
  const result = await estimateSeasonalTrend(values, 5, [5]);
  assert.ok(Math.abs(result.slope_per_bucket - 11 / 6) < 1e-15);
  assert.deepEqual({ ...result, slope_per_bucket: 0 }, {
    method: 'seasonal_theil_sen', slope_per_bucket: 0, direction: 'up',
    observations: 5, pairs: 10, phases: 1, phase_observations: [5], first_index: 0, last_index: 6,
  });
  const falling = await estimateSeasonalTrend(values.map(value => value === null ? null : -value), 5, [5]);
  assert.equal(falling.slope_per_bucket, -result.slope_per_bucket);
  assert.equal(falling.direction, 'down');
});

test('cancel fixed seasonal levels while retaining gaps and resisting a single spike', async () => {
  const values = Array.from({ length: 12 }, (_, i) => (i + 11) % 2 * 450 + i * 3);
  values[3] = null;
  values[8] = null;
  values[6] += 90000;
  const result = await estimateSeasonalTrend(values, 11, [6, 5]);
  assert.deepEqual(result, { method: 'seasonal_theil_sen', slope_per_bucket: 3, direction: 'up',
    observations: 10, pairs: 20, phases: 2, phase_observations: [5, 5], first_index: 0, last_index: 11 });
  const unequalPhases = await estimateSeasonalTrend([...values, 36 + 450], 11, [6, 5]);
  assert.deepEqual(unequalPhases.phase_observations, [5, 6]);
  assert.equal(unequalPhases.pairs, 25);
});

test('constant values stay flat at safe magnitude even with one maximal spike', async () => {
  const large = Number.MAX_SAFE_INTEGER;
  const values = [large, large, -large, large, large, large, large];
  const result = await estimateSeasonalTrend(values, 5, [5]);
  assert.equal(result.slope_per_bucket, 0);
  assert.equal(result.direction, 'flat');
  assert.equal(result.pairs, 21);
});

test('preserve the direction of tied subnormal slopes for even pair counts', async () => {
  for (const count of [5, 33]) {
    for (const step of [Number.MIN_VALUE, -Number.MIN_VALUE]) {
      const values = Array.from({ length: count }, (_, index) => index * step);
      const result = await estimateSeasonalTrend(values, 5, [5]);
      assert.equal(result.slope_per_bucket, step);
      assert.equal(result.direction, step > 0 ? 'up' : 'down');
    }
  }
});

test('omit trend when any phase lacks the reference or assessment sample floor', async () => {
  const values = Array.from({ length: 10 }, (_, i) => i);
  assert.equal(await estimateSeasonalTrend(values, 9, [5, 4]), undefined);
  assert.equal(await estimateSeasonalTrend(values.with(5, null), 10, [5, 5]), undefined);
  assert.equal(await estimateSeasonalTrend(values.slice(0, 4), 5, [5]), undefined);
});

test('compute the exact pair median at the bucket limit and yield to the event loop', async () => {
  // For y=x² the slope of any pair is i+j, symmetric about 994.
  const values = Array.from({ length: 995 }, (_, i) => i * i);
  let ran = false;
  setImmediate(() => { ran = true; });
  const result = await estimateSeasonalTrend(values, 5, [5]);
  assert.equal(ran, true);
  assert.equal(result.slope_per_bucket, 994);
  assert.equal(result.pairs, 494515);
  assert.equal(result.observations, 995);
  await assert.rejects(estimateSeasonalTrend([...values, 0], 5, [5]), { code: 'LIMIT_EXCEEDED' });
});

test('observe cancellation within the bounded pair work', async () => {
  const values = Array.from({ length: 995 }, (_, i) => i * i);
  const controller = new AbortController();
  const reason = new Error('stopped');
  setImmediate(() => controller.abort(reason));
  await assert.rejects(estimateSeasonalTrend(values, 5, [5], controller.signal), error => error === reason);
});

// Derive the reference directly from the calendar, without grouping,
// partial sorting or sharing the selection code with the implementation.
function sortedMedian(values, step) {
  const slopes = [];
  for (let i = 0; i < values.length; i++) {
    if (values[i] === null) continue;
    for (let j = i + step; j < values.length; j += step) {
      if (values[j] !== null) slopes.push((values[j] - values[i]) / (j - i));
    }
  }
  const sorted = Float64Array.from(slopes).sort();
  const k = sorted.length >> 1;
  const value = slopes.length % 2 ? sorted[k] : (sorted[k - 1] + sorted[k]) / 2;
  return { count: slopes.length, value: value === 0 ? 0 : value };
}

test('match both middle ranks around the sort boundary, including ties and opposite extremes', async () => {
  for (const n of [32, 33, 34, 181, 182, 184, 365]) {
    for (const shape of [
      i => (i * 37) % 101 - 50 + (i % 7) / 8 + i / 4,
      i => (i % 2 ? 1 : -1) * (Number.MAX_SAFE_INTEGER - i % 19),
      i => (i % 5 === 3 ? 9 : 7) + (i % 11 === 0 ? i : 0),
      i => 3 - i / 4,
      i => i * Number.MIN_VALUE,
      () => 42,
    ]) {
      const values = Array.from({ length: n }, (_, i) => shape(i));
      const result = await estimateSeasonalTrend(values, 5, [5]);
      const expected = sortedMedian(values, 1);
      assert.equal(result.pairs, expected.count);
      assert.equal(result.slope_per_bucket, expected.value);
    }
  }
});

test('match the exact slope with unequal phase populations and an offset baseline', async () => {
  const counts = [110, 90, 70, 60, 50, 40, 30];
  const values = Array.from({ length: 770 }, (_, i) => {
    const phase = (41 + i) % 7;
    const round = Math.floor(i / 7);
    return round >= counts[phase] ? null : phase * 13 + round / 4 + ((round * 19 + i) % 11) / 2;
  });
  const result = await estimateSeasonalTrend(values, 41, [6, 6, 6, 6, 6, 6, 5]);
  assert.deepEqual(result.phase_observations, counts);
  assert.equal(result.observations, 450);
  assert.equal(result.pairs, 16625);
  assert.equal(result.slope_per_bucket, sortedMedian(values, 7).value);
});

test('cancel during median selection after the pair generation checkpoint', async () => {
  // 16,471 pairs use one yield while generating and another while selecting.
  const values = Array.from({ length: 182 }, (_, i) => i);
  const controller = new AbortController();
  const reason = new Error('stop selecting');
  setImmediate(() => setImmediate(() => controller.abort(reason)));
  await assert.rejects(estimateSeasonalTrend(values, 5, [5], controller.signal), error => error === reason);
});
