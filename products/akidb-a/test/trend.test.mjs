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
