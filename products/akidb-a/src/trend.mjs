// Licensed under the Apache License, Version 2.0.

import { setImmediate } from 'node:timers/promises';
import { maxAnomalyBuckets } from './analysis-contracts.mjs';
import { check } from './contract.mjs';
import { numeric } from './series.mjs';

const minPhaseSamples = 5;
const pairsPerTurn = 16_384;
const mergePerTurn = 2_048;

function midpoint(lower, upper) {
  // Halve first so averaging cannot overflow or subtract opposite signs.
  return lower / 2 + upper / 2;
}

async function median(slopes, signal) {
  const middle = Math.floor(slopes.length / 2);
  const odd = slopes.length % 2;
  if (slopes.length <= pairsPerTurn) {
    slopes.sort();
    return odd ? slopes[middle] : midpoint(slopes[middle - 1], slopes[middle]);
  }
  // Sort bounded views in place, then merge only through the middle pair.
  // One native sort over the entire array would delay cancellation.
  const runs = [];
  for (let start = 0; start < slopes.length; start += pairsPerTurn) {
    const end = Math.min(start + pairsPerTurn, slopes.length);
    slopes.subarray(start, end).sort();
    runs.push({ next: start, end });
    await setImmediate();
    signal?.throwIfAborted();
  }
  let lower;
  let upper;
  // At most 31 runs at the calendar limit. Only the current heads matter.
  for (let index = 0; index <= middle; index++) {
    let first;
    let least = Infinity;
    for (const run of runs) {
      if (run.next < run.end && slopes[run.next] < least) {
        least = slopes[run.next];
        first = run;
      }
    }
    lower = upper;
    upper = least;
    first.next++;
    if (index % mergePerTurn === mergePerTurn - 1) {
      await setImmediate();
      signal?.throwIfAborted();
    }
  }
  return odd ? upper : midpoint(lower, upper);
}

/**
 * Theil–Sen slope over all observed pairs within the same seasonal phase.
 * The original calendar position determines the pair's distance. Five
 * observations per phase prevent a single spike from controlling its median.
 */
export async function estimateSeasonalTrend(values, baselineBuckets, phaseSamples, signal) {
  signal?.throwIfAborted();
  check(Number.isSafeInteger(baselineBuckets) && baselineBuckets >= 0);
  check(baselineBuckets + values.length <= maxAnomalyBuckets, 'LIMIT_EXCEEDED');
  const phases = phaseSamples.length;
  check(phases > 0);
  if (phaseSamples.some(n => n < minPhaseSamples)) return;

  const groups = Array.from({ length: phases }, () => []);
  let firstIndex;
  let lastIndex;
  let observations = 0;
  for (const [index, value] of values.entries()) {
    if (value === null) continue;
    groups[(baselineBuckets + index) % phases].push({ index, value: numeric(value) });
    firstIndex ??= index;
    lastIndex = index;
    observations++;
  }
  const phaseObservations = groups.map(group => group.length);
  if (phaseObservations.some(n => n < minPhaseSamples)) return;

  const pairs = phaseObservations.reduce((count, n) => count + n * (n - 1) / 2, 0);
  const slopes = new Float64Array(pairs);
  let offset = 0;
  let checkpoint = 0;
  for (const group of groups) {
    for (const [index, from] of group.entries()) {
      for (let j = index + 1; j < group.length; j++) {
        const to = group[j];
        slopes[offset++] = (to.value - from.value) / (to.index - from.index);
      }
      if (offset - checkpoint >= pairsPerTurn) {
        await setImmediate();
        signal?.throwIfAborted();
        checkpoint = offset;
      }
    }
  }
  const slope = await median(slopes, signal);
  signal?.throwIfAborted();
  return {
    method: 'seasonal_theil_sen', slope_per_bucket: slope === 0 ? 0 : slope,
    direction: slope === 0 ? 'flat' : slope > 0 ? 'up' : 'down',
    observations, pairs, phases, phase_observations: phaseObservations,
    first_index: firstIndex, last_index: lastIndex,
  };
}
