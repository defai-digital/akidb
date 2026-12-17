// Licensed under the Apache License, Version 2.0.

import { setImmediate } from 'node:timers/promises';
import { maxAnomalyBuckets } from './analysis-calendar.mjs';
import { check } from './contract.mjs';
import { numeric } from './series.mjs';

const minPhaseSamples = 5;
const pairsPerTurn = 16_384;
const mergePerTurn = 2_048;
const smallSortPairs = 512;

function midpoint(lower, upper) {
  // Observations are bounded by MAX_SAFE_INTEGER, so the sum of two
  // slopes cannot overflow. Add before halving to preserve subnormals.
  return (lower + upper) / 2;
}

async function mergeToRank(slopes, middle, odd, signal) {
  // Sort bounded views in place and merge up to the requested ranks.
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

// Keep both requested ranks in [start, end). If only one is in the
// band equal to the pivot, retain that edge of the band for the midpoint.
async function median(slopes, signal) {
  const upper = Math.floor(slopes.length / 2);
  const lower = Math.floor((slopes.length - 1) / 2);
  const odd = lower === upper;
  if (slopes.length <= smallSortPairs) {
    slopes.sort();
    return odd ? slopes[upper] : midpoint(slopes[lower], slopes[upper]);
  }
  const sample = new Float64Array(33);
  let start = 0, end = slopes.length;
  let remaining = pairsPerTurn;
  // Bound the total partition work even for an adversarial input.
  let budget = 4 * slopes.length;
  while (end - start > smallSortPairs && end - start <= budget) {
    const size = end - start;
    budget -= size;
    // An evenly spaced sample estimates the target quantile. Only the
    // exact partition counts decide which ranks to discard.
    for (let i = 0; i < sample.length; i++) {
      sample[i] = slopes[start + Math.floor((i + 0.5) * size / sample.length)];
    }
    const pivot = sample.sort()[Math.floor((upper - start) * sample.length / size)];
    let left = start, right = end;
    for (let i = start; i < right;) {
      const value = slopes[i];
      if (value < pivot) {
        slopes[i] = slopes[left];
        slopes[left] = value;
        i++;
        left++;
      } else if (value > pivot) {
        right--;
        slopes[i] = slopes[right];
        slopes[right] = value;
      } else {
        i++;
      }
      if (--remaining === 0) {
        await setImmediate();
        signal?.throwIfAborted();
        remaining = pairsPerTurn;
      }
    }
    // [start, left) < pivot, [left, right) == pivot, [right, end) > pivot.
    if (lower < left) end = Math.max(left, upper + 1);
    else if (upper >= right) start = Math.min(right, lower);
    else return pivot;
  }
  const slice = slopes.subarray(start, end);
  if (slice.length > remaining) {
    await setImmediate();
    signal?.throwIfAborted();
  }
  if (slice.length > pairsPerTurn) return mergeToRank(slice, upper - start, odd, signal);
  slice.sort();
  return odd ? slopes[upper] : midpoint(slopes[lower], slopes[upper]);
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
