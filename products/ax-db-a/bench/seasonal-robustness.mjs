// Licensed under the Apache License, Version 2.0.

import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { detectAnomalies } from '../index.mjs';
import { isEntry } from './entry.mjs';

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export const seasonalRobustnessDesign = freeze({
  version: 'akidb-a-seasonal-gaussian-robustness-v1', seed: 0x6178c321, bootstrap_seed_xor: 0xd179b4a3,
  generator: 'mulberry32_box_muller', cell_seed_rule: 'seed XOR (season_length << 24) XOR (reference_per_phase << 16) XOR round(assessment_scale * 100)',
  seasons: [1, 7], reference_per_phase: [12, 48], assessment_scales: [1, 1.3], baseline_scale: 1,
  phase_locations: [0, 3, -2, 6, 1, 4, -3], assessment_slots: 48,
  spikes: [{ slot: 6, effect: 2 }, { slot: 29, effect: -4 }],
  shift: { start: 17, effect: 4, durations: [3, 6] }, sign_rule: 'positive on odd replicates and negative on even replicates',
  detector: { name: 'seasonal_mad', version: 1, threshold: 3.5, shift_threshold: 2,
    change_window: 3, minimum_deviation: 0 },
  pairing: 'shared_baseline_and_assessment_innovations', oracle: 'known_phase_center_and_assessment_scale',
  spike_match: 'alert_presence_at_labeled_slot', shift_match: 'first_same_direction_overlapping_run',
  interval_method: 'paired_series_percentile_bootstrap',
  smoke_trials: 100, full_trials: 1000, bootstrap_resamples: 2000, interval_probability: 0.95,
});
export const seasonalRobustnessSha256 = createHash('sha256')
  .update(JSON.stringify(seasonalRobustnessDesign)).digest('hex');
const frozenSha256 = '3572c57cee11c38be7016d857601612de07084dd9b5b5c4f358ed7f6c5dd3055';

const design = seasonalRobustnessDesign;

export const seasonalPoolingDesign = freeze({
  version: 'akidb-a-seasonal-pooling-v1', reference_design_sha256: frozenSha256,
  split_seeds: { development: 0x248ad71f, confirmation: 0x39d1b6c5 },
  season_length: 7,
  profiles: [
    { name: 'common_scale', salt: 0x531abc01, scales: [1, 1, 1, 1, 1, 1, 1], lattice: 0 },
    { name: 'unequal_scale', salt: 0x1294a902, scales: [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2], lattice: 0 },
    { name: 'quantized', salt: 0x671cbe03, scales: [1, 1, 1, 1, 1, 1, 1], lattice: 1 },
  ],
  seed_rule: 'the reference cell seed formula with the selected split seed, XOR the profile salt',
  quantization: 'round baseline and unshifted assessment measurements to nearest lattice unit before injections',
  candidate: 'fixed per-phase medians and one median of absolute centered reference deviations; use the default detector on zero pooled MAD',
  candidate_scale_factor: 0.6744897501960817,
});
export const seasonalPoolingSha256 = createHash('sha256').update(JSON.stringify(seasonalPoolingDesign)).digest('hex');
const frozenPoolingSha256 = 'd24c747895bab9f61a1c10fe1b31e740b0e3d20b32840e0afbbeee7f86708676';

function uniformGenerator(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32;
  };
}

function normalGenerator(seed) {
  const uniform = uniformGenerator(seed);
  let spare;
  return () => {
    if (spare !== undefined) {
      const value = spare;
      spare = undefined;
      return value;
    }
    const radius = Math.sqrt(-2 * Math.log(1 - uniform()));
    const angle = 2 * Math.PI * uniform();
    spare = radius * Math.sin(angle);
    return radius * Math.cos(angle);
  };
}

function classifyScores(values, scoreAt) {
  const { threshold, shift_threshold, change_window } = design.detector;
  const anomalies = [];
  const changes = [];
  let run = 0;
  let previous = null;
  for (const [index, value] of values.entries()) {
    const score = scoreAt(index, value);
    const direction = score > 0 ? 'up' : 'down';
    if (Math.abs(score) > threshold) anomalies.push({ index, direction });
    run = Math.abs(score) > shift_threshold ? (previous === direction ? run + 1 : 1) : 0;
    if (run === change_window) changes.push({ start: index - run + 1, confirmed_at: index, direction });
    previous = direction;
  }
  return { anomalies, changes };
}

function createPooledDetector(baseline, season_length) {
  const { phases } = detectAnomalies({ baseline, values: [], season_length });
  const offsets = baseline.map((value, index) => Math.abs(value - phases[index % season_length].median))
    .sort((left, right) => left - right);
  const pooledMad = (offsets[Math.floor((offsets.length - 1) / 2)] + offsets[Math.floor(offsets.length / 2)]) / 2;
  if (pooledMad === 0) return values => detectAnomalies({ baseline, values, season_length });
  // The simulations always provide full reference coverage for every phase.
  return values => classifyScores(values, (index, value) => {
    const phase = phases[(baseline.length + index) % season_length];
    return (value - phase.median) * seasonalPoolingDesign.candidate_scale_factor / pooledMad;
  });
}

function shiftResult(events, duration, direction) {
  const start = design.shift.start;
  const end = start + duration - 1;
  const matched = events.find(event => event.direction === direction && event.start <= end && event.confirmed_at >= start);
  return {
    exact: Number(matched?.start === start && matched?.confirmed_at === start + design.detector.change_window - 1),
    overlap: Number(Boolean(matched)), unmatched: events.length - Number(Boolean(matched)),
    delay: matched ? matched.start - start : null,
  };
}

function observe(detect, nullValues, spikeValues, shifts, sign) {
  const quiet = detect(nullValues);
  const spikes = detect(spikeValues).anomalies;
  const two = spikes.find(alert => alert.index === design.spikes[0].slot);
  const four = spikes.find(alert => alert.index === design.spikes[1].slot);
  const hitTwo = Number(Boolean(two));
  const hitFour = Number(Boolean(four));
  const direction = sign > 0 ? 'up' : 'down';
  const opposite = sign > 0 ? 'down' : 'up';
  const [short, long] = shifts.map(({ duration, values }) => shiftResult(detect(values).changes, duration, direction));
  return {
    counts: {
      null_alerts: quiet.anomalies.length, null_alert_windows: Number(quiet.anomalies.length > 0),
      null_change_windows: Number(quiet.changes.length > 0), hit_2: hitTwo, hit_4: hitFour,
      mixed_false_alerts: spikes.length - hitTwo - hitFour,
      misdirected_spikes: Number(Boolean(two && two.direction !== direction)) + Number(Boolean(four && four.direction !== opposite)),
      shift_3_exact: short.exact, shift_3_overlap: short.overlap, shift_3_unmatched: short.unmatched,
      shift_6_exact: long.exact, shift_6_overlap: long.overlap, shift_6_unmatched: long.unmatched,
    },
    delays: [short.delay, long.delay],
  };
}

const fraction = (numerator, denominator) => denominator ? numerator / denominator : null;
function rates(counts, trials) {
  const hits = counts.hit_2 + counts.hit_4;
  return {
    null_point_fpr: counts.null_alerts / (trials * design.assessment_slots),
    null_window_alert_rate: counts.null_alert_windows / trials,
    null_window_shift_rate: counts.null_change_windows / trials,
    mixed_point_precision: fraction(hits, hits + counts.mixed_false_alerts),
    recall_2_sigma: counts.hit_2 / trials, recall_4_sigma: counts.hit_4 / trials,
    shift_3_exact_recall: counts.shift_3_exact / trials, shift_3_overlap_recall: counts.shift_3_overlap / trials,
    shift_6_exact_recall: counts.shift_6_exact / trials, shift_6_overlap_recall: counts.shift_6_overlap / trials,
  };
}

function rawSummary(counts, delays, trials) {
  const predicted = counts.hit_2 + counts.hit_4 + counts.mixed_false_alerts;
  const negatives = (design.assessment_slots - design.spikes.length) * trials;
  return {
    null_points: { fp: counts.null_alerts, tn: trials * design.assessment_slots - counts.null_alerts },
    null_windows: { evaluated: trials, with_alert: counts.null_alert_windows, with_change: counts.null_change_windows },
    mixed_points: { tp: counts.hit_2 + counts.hit_4, fp: counts.mixed_false_alerts,
      fn: design.spikes.length * trials - counts.hit_2 - counts.hit_4, tn: negatives - counts.mixed_false_alerts,
      predicted, misdirected: counts.misdirected_spikes },
    injection_hits: [{ sigma: 2, hits: counts.hit_2, trials }, { sigma: 4, hits: counts.hit_4, trials }],
    changes: design.shift.durations.map((duration, index) => ({ duration, trials,
      exact: counts[`shift_${duration}_exact`], overlap: counts[`shift_${duration}_overlap`],
      missed: trials - counts[`shift_${duration}_overlap`], unmatched: counts[`shift_${duration}_unmatched`],
      onset_delay_histogram: Object.fromEntries(delays[index]),
    })),
  };
}

function percentileInterval(samples) {
  if (!samples.length) return null;
  samples.sort((a, b) => a - b);
  const alpha = (1 - design.interval_probability) / 2;
  const at = p => samples[Math.max(0, Math.ceil(p * samples.length) - 1)];
  return [at(alpha), at(1 - alpha)];
}

function summarize(pairs, seed, names, differenceName) {
  const keys = Object.keys(pairs[0][0].counts);
  const width = keys.length;
  const trials = pairs.length;
  const rows = pairs.map(pair => Float64Array.from(pair.flatMap(({ counts }) => keys.map(key => counts[key]))));
  const sums = new Float64Array(width * 2);
  function add(row) {
    for (let index = 0; index < sums.length; index++) sums[index] += row[index];
  }
  function decoded(offset) {
    return Object.fromEntries(keys.map((key, index) => [key, sums[offset + index]]));
  }
  for (const row of rows) add(row);
  const counts = [decoded(0), decoded(width)];
  const estimates = counts.map(count => rates(count, trials));
  const metrics = Object.keys(estimates[0]);
  const samples = Object.fromEntries(metrics.map(metric => [metric, [[], [], []]]));
  const uniform = uniformGenerator(seed);
  for (let repeat = 0; repeat < design.bootstrap_resamples; repeat++) {
    sums.fill(0);
    for (let position = 0; position < trials; position++) add(rows[Math.floor(uniform() * trials)]);
    const first = rates(decoded(0), trials);
    const second = rates(decoded(width), trials);
    for (const metric of metrics) {
      const [left, right, difference] = samples[metric];
      if (first[metric] !== null) left.push(first[metric]);
      if (second[metric] !== null) right.push(second[metric]);
      if (first[metric] !== null && second[metric] !== null) difference.push(first[metric] - second[metric]);
    }
  }
  const summarizeRates = (index, valueOf) => Object.fromEntries(metrics.map(metric => [metric, {
    estimate: valueOf(metric), interval: percentileInterval(samples[metric][index]), resamples: samples[metric][index].length,
  }]));
  const result = Object.fromEntries(names.map((name, index) => {
    const delays = [new Map(), new Map()];
    for (const pair of pairs) for (const [offset, delay] of pair[index].delays.entries()) {
      if (delay !== null) delays[offset].set(delay, (delays[offset].get(delay) ?? 0) + 1);
    }
    return [name, { ...rawSummary(counts[index], delays, trials), rates: summarizeRates(index, metric => estimates[index][metric]) }];
  }));
  result[differenceName] = summarizeRates(2, metric => {
    const [first, second] = estimates.map(summary => summary[metric]);
    return first === null || second === null ? null : first - second;
  });
  return result;
}

function evaluateCell(season_length, reference_per_phase, assessment_scale, trials, pooling) {
  const seed = ((pooling?.seed ?? design.seed) ^ (season_length << 24) ^ (reference_per_phase << 16) ^
    Math.round(assessment_scale * 100) ^ (pooling?.profile.salt ?? 0)) >>> 0;
  const bootstrap_seed = (seed ^ design.bootstrap_seed_xor) >>> 0;
  const normal = normalGenerator(seed);
  const location = index => design.phase_locations[index % season_length];
  const measurement = (index, scale) => {
    const level = location(index) + (pooling?.profile.scales[index % season_length] ?? 1) * scale * normal();
    const lattice = pooling?.profile.lattice;
    return lattice ? Math.round(level / lattice) * lattice : level;
  };
  const pairs = [];
  for (let trial = 0; trial < trials; trial++) {
    const baseline = Array.from({ length: reference_per_phase * season_length }, (_, index) => measurement(index, 1));
    const nullValues = Array.from({ length: design.assessment_slots }, (_, index) => measurement(index, assessment_scale));
    const sign = trial % 2 ? 1 : -1;
    const spikeValues = nullValues.slice();
    for (const { slot, effect } of design.spikes) spikeValues[slot] += sign * effect;
    const shifts = design.shift.durations.map(duration => ({ duration,
      values: nullValues.map((value, index) => index >= design.shift.start && index < design.shift.start + duration
        ? value + sign * design.shift.effect : value),
    }));
    const observeDetector = detector => observe(detector, nullValues, spikeValues, shifts, sign);
    const baselineResult = observeDetector(values => detectAnomalies({ baseline, values, season_length }));
    pairs.push(pooling
      ? [observeDetector(createPooledDetector(baseline, season_length)), baselineResult]
      : [baselineResult, observeDetector(values => classifyScores(values,
        (index, value) => (value - location(index)) / assessment_scale))]);
  }
  const names = pooling ? ['pooled_mad', 'detector'] : ['detector', 'known_center_scale'];
  const difference = pooling ? 'pooled_minus_detector' : 'detector_minus_oracle';
  return { ...(pooling && { profile: pooling.profile.name }), season_length, reference_per_phase, assessment_scale,
    seed, bootstrap_seed, trials, ...summarize(pairs, bootstrap_seed, names, difference) };
}

function verifyDesign(trials) {
  if (!Number.isSafeInteger(trials) || trials < 1 || trials > design.full_trials) throw new RangeError('Invalid trial count');
  if (seasonalRobustnessSha256 !== frozenSha256) throw new Error('The seasonal robustness design has changed');
  const defaults = detectAnomalies({ baseline: [], values: [] });
  if (Object.entries(design.detector).some(([key, value]) => defaults[key === 'name' ? 'method' : key] !== value)) {
    throw new Error('The product seasonal MAD defaults have changed');
  }
}

export function runSeasonalRobustness({ trials = design.smoke_trials } = {}) {
  verifyDesign(trials);
  const cells = design.seasons.flatMap(season => design.reference_per_phase.flatMap(reference =>
    design.assessment_scales.map(scale => evaluateCell(season, reference, scale, trials))));
  return {
    format: 'akidb-a-seasonal-robustness-report-v1', design_sha256: seasonalRobustnessSha256, design,
    mode: trials === design.full_trials ? 'full' : 'smoke', total_independent_windows: cells.length * trials,
    resource_bounds: { largest_reference_slots: Math.max(...design.seasons) * Math.max(...design.reference_per_phase),
      assessment_slots: design.assessment_slots, detector_calls_per_window: 4, oracle_calls_per_window: 4,
      native_database: false, external_traffic: false },
    measurement: {
      pairing: 'Null, spike and both sustained-shift windows share the same generated innovations and each pair shares one fixed training baseline.',
      point_labels: 'Point recall scores alert presence at each injected slot. Mixed precision uses the fixed two-injection prevalence. Null FPR uses the paired no-location-change window.',
      shift_labels: 'Exact recall requires the labeled onset and confirmation three slots into the run. Overlap recall requires a matching direction and at least one overlapping slot. Delay is the reported start minus the labeled start.',
      oracle: 'The simulator oracle uses the true phase centers and true assessment noise scale with the same score and change rules.',
      intervals: 'Paired percentile bootstrap intervals resample whole independent series. They describe Monte Carlo uncertainty under this Gaussian design. An all-zero sample produces a degenerate interval.',
    },
    cells,
  };
}

export function runSeasonalPooling({ split, trials = design.smoke_trials } = {}) {
  verifyDesign(trials);
  const { profiles, season_length, split_seeds } = seasonalPoolingDesign;
  if (typeof split !== 'string' || !Object.hasOwn(split_seeds, split)) throw new RangeError('Invalid seasonal pooling split');
  if (seasonalPoolingSha256 !== frozenPoolingSha256) throw new Error('The seasonal pooling design has changed');
  const cells = profiles.flatMap(profile => design.reference_per_phase.flatMap(reference =>
    design.assessment_scales.map(scale => evaluateCell(season_length, reference, scale, trials,
      { seed: split_seeds[split], profile }))));
  return {
    format: 'akidb-a-seasonal-pooling-report-v1', design_sha256: seasonalPoolingSha256,
    design: seasonalPoolingDesign, reference_design: design, split,
    mode: trials === design.full_trials ? 'full' : 'smoke',
    total_independent_windows: cells.length * trials, cells,
  };
}

if (isEntry(import.meta)) {
  const { values } = parseArgs({ options: { full: { type: 'boolean' },
    pooling: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) {
    console.log('Usage: node bench/seasonal-robustness.mjs [--full] [--pooling development|confirmation]\n\nSimulate 100 or 1,000 independent windows per cell.');
  } else {
    const start = performance.now();
    const trials = values.full ? design.full_trials : design.smoke_trials;
    const report = values.pooling === undefined ? runSeasonalRobustness({ trials })
      : runSeasonalPooling({ split: values.pooling, trials });
    console.log(JSON.stringify({ ...report, node: process.version, elapsed_ms: performance.now() - start }, null, 2));
  }
}
