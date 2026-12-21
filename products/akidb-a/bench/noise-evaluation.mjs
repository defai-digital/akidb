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

// Frozen synthetic design. Every series is generated from its own seed in a
// split-specific seed stream. The development and holdout streams are disjoint
// by construction and are checked again by comparing series hashes.
export const noiseEvaluationDesign = freeze({
  version: 'akidb-a-noise-evaluation-v1',
  generator: 'mulberry32_box_muller',
  seed_rule: 'split_seed XOR (season_length << 24) XOR (history_per_phase << 16) XOR (noise_index << 14) XOR (event_index << 12) XOR replicate',
  split_seeds: { development: 0x51ab3c7d, holdout: 0x7c9e2f41 },
  seasons: [1, 7],
  history_per_phase: [12, 48],
  noise_levels: [
    { name: 'low', sigma_effect_multiple: 0.1 },
    { name: 'medium', sigma_effect_multiple: 0.25 },
    { name: 'high', sigma_effect_multiple: 0.5 },
  ],
  noise_rule: 'noise standard deviation in cents is sigma_effect_multiple times effect_cents',
  events: ['null', 'spike', 'shift'],
  assessment_slots: 48,
  base_level_cents: 5000,
  effect_cents: 800,
  phase_offsets_cents: [0, 120, 240, 180, 60, 300, 120],
  spikes: [{ slot: 6, direction: 'up' }, { slot: 29, direction: 'down' }],
  shift: { start: 18, duration: 6, direction_rule: 'up on even replicates and down on odd replicates' },
  integer_unit: 'cent',
  detector_defaults: { threshold: 3.5, shift_threshold: 2, change_window: 3, minimum_deviation: 0 },
  candidates: [
    { name: 'default', threshold: 3.5, shift_threshold: 2, change_window: 3, minimum_deviation: 0 },
    { name: 'threshold-2.5', threshold: 2.5, shift_threshold: 2, change_window: 3, minimum_deviation: 0 },
    { name: 'threshold-4.5', threshold: 4.5, shift_threshold: 2, change_window: 3, minimum_deviation: 0 },
    { name: 'threshold-5.5', threshold: 5.5, shift_threshold: 2, change_window: 3, minimum_deviation: 0 },
    { name: 'threshold-6', threshold: 6, shift_threshold: 2, change_window: 3, minimum_deviation: 0 },
    { name: 'threshold-6.5', threshold: 6.5, shift_threshold: 2, change_window: 3, minimum_deviation: 0 },
  ],
  criteria: {
    precision: 0.85,
    recall: 0.8,
    selection: 'maximize point recall subject to point precision at or above the precision floor',
  },
  point_labels: 'null series have no positive slots; spike series label each injected spike slot',
  shift_labels: 'the first same-direction change overlapping the labeled shift window matches',
  coupling: 'noise standard deviation is constant across seasons, histories and event types within a noise level',
  smoke_trials: 4,
  full_trials: 400,
});

export const noiseEvaluationSha256 = createHash('sha256')
  .update(JSON.stringify(noiseEvaluationDesign)).digest('hex');
const frozenSha256 = 'fb85d033763e7c8ea8da0dacaa02cefc75c6936d7fbfdc31450a3473726d5c37';

// Freeze the extended candidate list separately. The original design, MAD
// controls, labels, split seeds, scoring and effect scope stay reproducible.
export const noiseCandidates = freeze([
  ...noiseEvaluationDesign.candidates,
  { name: 'pooled-t', method: 'seasonal_pooled_t', point_alpha: 0.0027, shift_threshold: 2,
    change_window: 3, minimum_deviation: 0 },
]);
const candidateSha256 = createHash('sha256').update(JSON.stringify(noiseCandidates)).digest('hex');
const frozenCandidates = 'de54a3ce3d17747bc9d41a5150be2e5bb64343b9c0c5b26d8e19f515e01f91c9';

// The meter targets apply only to effects of at least four noise standard
// deviations. An oracle that knows the true level and noise reaches about
// 66% recall at 85% precision once 2-sigma spikes are included (see
// bench/noise-oracle-bound.mjs). Smaller effects are reported, not gated.
// The generation design above is unchanged.
export const targetScope = freeze({
  minimum_effect_sigmas: 4,
  rule: 'targets apply to series whose noise standard deviation is at most the effect divided by minimum_effect_sigmas',
});
export const inTargetScope = sigmaEffectMultiple =>
  sigmaEffectMultiple * targetScope.minimum_effect_sigmas <= 1;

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

export function seriesHash(series) {
  const payload = { season_length: series.season_length, baseline: series.baseline, values: series.values };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function conditionSeed(splitSeed, seasonLength, historyPerPhase, noiseIndex, eventIndex, replicate) {
  return (splitSeed ^ (seasonLength << 24) ^ (historyPerPhase << 16) ^ (noiseIndex << 14) ^
    (eventIndex << 12) ^ replicate) >>> 0;
}

export function generateSeries({ seed, split = null, replicate = 0, season_length, history_per_phase, noise, event }) {
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) throw new RangeError('Invalid series seed');
  if (!Number.isSafeInteger(season_length) || season_length < 1) throw new RangeError('Invalid season length');
  if (!Number.isSafeInteger(history_per_phase) || history_per_phase < 1) throw new RangeError('Invalid history');
  if (!noise || typeof noise.name !== 'string' || !Number.isFinite(noise.sigma_effect_multiple) ||
    noise.sigma_effect_multiple < 0) throw new TypeError('Invalid noise level');
  if (!['null', 'spike', 'shift'].includes(event)) throw new RangeError('Invalid event');

  const sigma = noise.sigma_effect_multiple * noiseEvaluationDesign.effect_cents;
  const normal = normalGenerator(seed);
  const measurement = index => Math.round(noiseEvaluationDesign.base_level_cents +
    noiseEvaluationDesign.phase_offsets_cents[index % season_length] + sigma * normal());
  const baseline = Array.from({ length: history_per_phase * season_length }, (_, index) => measurement(index));
  const values = Array.from({ length: noiseEvaluationDesign.assessment_slots }, (_, index) => measurement(index));
  let positive_slots = [];
  let shift_start = null;
  let shift_duration = null;
  let shift_direction = null;
  if (event === 'spike') {
    positive_slots = noiseEvaluationDesign.spikes.map(spike => spike.slot).toSorted((left, right) => left - right);
    for (const { slot, direction } of noiseEvaluationDesign.spikes) {
      values[slot] += (direction === 'up' ? 1 : -1) * noiseEvaluationDesign.effect_cents;
    }
  } else if (event === 'shift') {
    const sign = replicate % 2 === 0 ? 1 : -1;
    shift_start = noiseEvaluationDesign.shift.start;
    shift_duration = noiseEvaluationDesign.shift.duration;
    shift_direction = sign > 0 ? 'up' : 'down';
    for (let index = shift_start; index < shift_start + shift_duration; index++) {
      values[index] += sign * noiseEvaluationDesign.effect_cents;
    }
  }
  const series = {
    id: `${split ?? 'series'}:s${season_length}:h${history_per_phase}:${noise.name}:${event}:${replicate}`,
    split, replicate, season_length, history_per_phase,
    noise: noise.name, noise_sigma_effect_multiple: noise.sigma_effect_multiple, noise_sigma_cents: sigma,
    event, baseline, values, positive_slots, shift_start, shift_duration, shift_direction,
  };
  series.hash = seriesHash(series);
  return series;
}

export function generateSplit(split, { trials = noiseEvaluationDesign.full_trials } = {}) {
  if (typeof split !== 'string' || !Object.hasOwn(noiseEvaluationDesign.split_seeds, split)) {
    throw new RangeError('Invalid noise evaluation split');
  }
  if (!Number.isSafeInteger(trials) || trials < 1 || trials > noiseEvaluationDesign.full_trials) {
    throw new RangeError('Invalid trial count');
  }
  const splitSeed = noiseEvaluationDesign.split_seeds[split];
  const series = [];
  noiseEvaluationDesign.seasons.forEach(season_length => {
    noiseEvaluationDesign.history_per_phase.forEach(history_per_phase => {
      noiseEvaluationDesign.noise_levels.forEach((noise, noiseIndex) => {
        noiseEvaluationDesign.events.forEach((event, eventIndex) => {
          for (let replicate = 0; replicate < trials; replicate++) {
            const seed = conditionSeed(splitSeed, season_length, history_per_phase, noiseIndex, eventIndex, replicate);
            series.push(generateSeries({ seed, split, replicate, season_length, history_per_phase, noise, event }));
          }
        });
      });
    });
  });
  return { split, seed: splitSeed, trials, series, hashes: series.map(entry => entry.hash) };
}

export function checkDisjointSplits(development, holdout) {
  if (!development || !Array.isArray(development.series) || !holdout || !Array.isArray(holdout.series)) {
    throw new TypeError('checkDisjointSplits requires two generated splits');
  }
  const hashOf = series => series.hash ?? seriesHash(series);
  const developmentHashesList = development.series.map(hashOf);
  const holdoutHashesList = holdout.series.map(hashOf);
  const developmentHashes = new Set(developmentHashesList);
  const shared = holdoutHashesList.filter(hash => developmentHashes.has(hash));
  if (shared.length) {
    throw new Error(`Series hashes appear in both development and holdout: ${shared.slice(0, 5).join(', ')}`);
  }
  const allHashes = new Set([...developmentHashesList, ...holdoutHashesList]);
  if (allHashes.size !== development.series.length + holdout.series.length) {
    throw new Error('Duplicate series hashes within the splits');
  }
  return {
    development_series: development.series.length,
    holdout_series: holdout.series.length,
    distinct_hashes: allHashes.size,
    shared_hashes: 0,
  };
}

export function emptyCounts() {
  return {
    point_tp: 0, point_fp: 0, point_fn: 0,
    null_observations: 0, null_false_alarms: 0,
    shift_trials: 0, shift_matched: 0, shift_onset_exact: 0, shift_onset_within_1: 0,
    shift_confirmation_delay_sum: 0,
  };
}

function addCounts(target, source) {
  for (const key of Object.keys(target)) target[key] += source[key];
}

export function seriesCounts(series, detection) {
  const counts = emptyCounts();
  const delays = [];
  const anomalies = detection.anomalies ?? [];
  const changes = detection.changes ?? [];
  if (series.event === 'null') {
    counts.null_observations = series.values.length;
    counts.null_false_alarms = anomalies.length;
    counts.point_fp = anomalies.length;
  } else if (series.event === 'spike') {
    const positives = new Set(series.positive_slots);
    const detected = new Set(anomalies.map(anomaly => anomaly.index));
    let tp = 0;
    for (const slot of positives) if (detected.has(slot)) tp++;
    counts.point_tp = tp;
    counts.point_fn = positives.size - tp;
    counts.point_fp = anomalies.filter(anomaly => !positives.has(anomaly.index)).length;
  } else if (series.event === 'shift') {
    counts.shift_trials = 1;
    const start = series.shift_start;
    const end = start + series.shift_duration - 1;
    const matched = changes.find(change => change.direction === series.shift_direction &&
      change.start <= end && change.confirmed_at >= start);
    if (matched) {
      counts.shift_matched = 1;
      const delay = matched.confirmed_at - start;
      counts.shift_confirmation_delay_sum = delay;
      delays.push(delay);
      if (matched.start === start) counts.shift_onset_exact = 1;
      if (Math.abs(matched.start - start) <= 1) counts.shift_onset_within_1 = 1;
    }
  }
  return { counts, delays };
}

export function computeMetrics(counts) {
  const predicted = counts.point_tp + counts.point_fp;
  const positives = counts.point_tp + counts.point_fn;
  return {
    point_precision: predicted ? counts.point_tp / predicted : null,
    point_recall: positives ? counts.point_tp / positives : null,
    false_alarms_per_100_null: counts.null_observations
      ? 100 * counts.null_false_alarms / counts.null_observations : null,
    shift_onset_exact_rate: counts.shift_trials ? counts.shift_onset_exact / counts.shift_trials : null,
    shift_onset_within_1_rate: counts.shift_trials ? counts.shift_onset_within_1 / counts.shift_trials : null,
    shift_confirmation_delay_mean: counts.shift_matched
      ? counts.shift_confirmation_delay_sum / counts.shift_matched : null,
  };
}

const detectorOptionKeys = ['method', 'point_alpha', 'threshold', 'shift_threshold', 'change_window', 'minimum_deviation'];

export function normalizeDetectorOptions(options = {}) {
  if (options === null || typeof options !== 'object') throw new TypeError('Detector options must be an object');
  const normalized = {};
  for (const key of detectorOptionKeys) {
    if (options[key] !== undefined) normalized[key] = options[key];
  }
  return normalized;
}

function delayHistogram(delays) {
  const counts = new Map();
  for (const delay of delays) counts.set(delay, (counts.get(delay) ?? 0) + 1);
  return Object.fromEntries([...counts.entries()].sort(([left], [right]) => left - right));
}

export function evaluate(split, detectorOptions = {}, { trials = noiseEvaluationDesign.smoke_trials } = {}) {
  const source = typeof split === 'string' ? generateSplit(split, { trials }) : split;
  if (!source || !Array.isArray(source.series)) {
    throw new TypeError('evaluate requires a generated split or split name');
  }
  const options = normalizeDetectorOptions(detectorOptions);
  const cells = new Map();
  const ensureCell = (noise, history, sigmaMultiple) => {
    const key = `${noise}|${history}`;
    if (!cells.has(key)) {
      cells.set(key, {
        noise, history_per_phase: history, noise_sigma_effect_multiple: sigmaMultiple,
        series_count: 0, counts: emptyCounts(), delays: [],
      });
    }
    return cells.get(key);
  };
  for (const noise of noiseEvaluationDesign.noise_levels) {
    for (const history of noiseEvaluationDesign.history_per_phase) {
      ensureCell(noise.name, history, noise.sigma_effect_multiple);
    }
  }
  const overall = { series_count: 0, counts: emptyCounts(), delays: [] };
  const scoped = { series_count: 0, counts: emptyCounts(), delays: [] };
  for (const series of source.series) {
    const cell = ensureCell(series.noise, series.history_per_phase, series.noise_sigma_effect_multiple);
    const detection = detectAnomalies({
      baseline: series.baseline, values: series.values, season_length: series.season_length, ...options,
    });
    const { counts, delays } = seriesCounts(series, detection);
    cell.series_count++;
    addCounts(cell.counts, counts);
    cell.delays.push(...delays);
    overall.series_count++;
    addCounts(overall.counts, counts);
    overall.delays.push(...delays);
    if (inTargetScope(series.noise_sigma_effect_multiple)) {
      scoped.series_count++;
      addCounts(scoped.counts, counts);
      scoped.delays.push(...delays);
    }
  }
  const finalizeCell = cell => ({
    noise: cell.noise,
    history_per_phase: cell.history_per_phase,
    noise_sigma_effect_multiple: cell.noise_sigma_effect_multiple,
    series_count: cell.series_count,
    counts: cell.counts,
    metrics: computeMetrics(cell.counts),
    confirmation_delay_histogram: delayHistogram(cell.delays),
  });
  return {
    split: source.split ?? null,
    trials: source.trials ?? null,
    detector_options: options,
    series_count: source.series.length,
    cells: [...cells.values()].map(finalizeCell),
    overall: {
      series_count: overall.series_count,
      counts: overall.counts,
      metrics: computeMetrics(overall.counts),
      confirmation_delay_histogram: delayHistogram(overall.delays),
    },
    in_scope: {
      minimum_effect_sigmas: targetScope.minimum_effect_sigmas,
      series_count: scoped.series_count,
      counts: scoped.counts,
      metrics: computeMetrics(scoped.counts),
      confirmation_delay_histogram: delayHistogram(scoped.delays),
    },
  };
}

export function chooseCandidate(evaluated, { minimumPrecision = noiseEvaluationDesign.criteria.precision } = {}) {
  let best = null;
  for (const entry of evaluated) {
    // Choose on the in-scope development series, where the targets apply.
    const metrics = entry.development?.in_scope?.metrics;
    if (!metrics) continue;
    const { point_precision: precision, point_recall: recall } = metrics;
    if (precision === null || recall === null || precision === undefined || recall === undefined) continue;
    if (precision < minimumPrecision) continue;
    if (!best || recall > best.recall || (recall === best.recall && precision > best.precision)) {
      best = { candidate: entry.candidate, precision, recall };
    }
  }
  return {
    selected: best?.candidate ?? null,
    point_precision: best?.precision ?? null,
    point_recall: best?.recall ?? null,
  };
}

function resolveDevelopment(source) {
  if (source === undefined) return generateSplit('development', { trials: noiseEvaluationDesign.smoke_trials });
  if (typeof source === 'string') {
    if (source !== 'development') throw new RangeError('Selection uses development data only');
    return generateSplit('development', { trials: noiseEvaluationDesign.smoke_trials });
  }
  if (source && typeof source === 'object' && Object.hasOwn(source, 'development')) {
    return resolveDevelopment(source.development);
  }
  if (source && typeof source === 'object' && Array.isArray(source.series)) {
    if (source.split !== 'development' || source.series.some(series => series.split !== 'development')) {
      throw new RangeError('Selection uses development data only');
    }
    return source;
  }
  throw new TypeError('select requires a development split or { development }');
}

// Selection receives only development data. It evaluates every candidate on
// that split and returns the choice; holdout evaluation happens outside.
export function select(candidates, source) {
  if (!Array.isArray(candidates) || !candidates.length) throw new TypeError('select requires candidate options');
  const development = resolveDevelopment(source);
  const evaluated = candidates.map(candidate => ({
    candidate,
    development: evaluate(development, candidate),
  }));
  const choice = chooseCandidate(evaluated);
  return {
    criterion: noiseEvaluationDesign.criteria.selection,
    minimum_precision: noiseEvaluationDesign.criteria.precision,
    minimum_recall: noiseEvaluationDesign.criteria.recall,
    development_series_count: development.series.length,
    evaluated,
    selected: choice.selected,
    selected_metrics: choice.selected === null ? null : {
      point_precision: choice.point_precision, point_recall: choice.point_recall,
    },
  };
}

function verifyDesign() {
  if (candidateSha256 !== frozenCandidates) throw new Error('The noise evaluation candidates have changed');
  if (noiseEvaluationSha256 !== frozenSha256) throw new Error('The noise evaluation design has changed');
  const defaults = detectAnomalies({ baseline: [], values: [] });
  if (Object.entries(noiseEvaluationDesign.detector_defaults).some(([key, value]) => defaults[key] !== value)) {
    throw new Error('The product seasonal MAD defaults have changed');
  }
  if (!Object.isFrozen(noiseEvaluationDesign) || !Object.isFrozen(noiseEvaluationDesign.noise_levels[0]) ||
    !Object.isFrozen(noiseEvaluationDesign.candidates[0]) || !Object.isFrozen(noiseEvaluationDesign.split_seeds)) {
    throw new Error('The noise evaluation design is not frozen');
  }
}

export function runNoiseEvaluation({ smoke = false, trials } = {}) {
  const trialCount = trials ?? (smoke ? noiseEvaluationDesign.smoke_trials : noiseEvaluationDesign.full_trials);
  if (!Number.isSafeInteger(trialCount) || trialCount < 1 || trialCount > noiseEvaluationDesign.full_trials) {
    throw new RangeError('Invalid trial count');
  }
  verifyDesign();
  const start = performance.now();
  const developmentSplit = generateSplit('development', { trials: trialCount });
  const selection = select(noiseCandidates, developmentSplit);
  const holdoutSplit = generateSplit('holdout', { trials: trialCount });
  const disjoint = checkDisjointSplits(developmentSplit, holdoutSplit);
  const selected = selection.selected;
  const evaluatedCandidate = selected ?? noiseCandidates[0];
  const fallbackUsed = selected === null;
  const matching = selection.evaluated.find(entry => entry.candidate === evaluatedCandidate);
  const development = matching ? matching.development : evaluate(developmentSplit, evaluatedCandidate);
  const holdout = evaluate(holdoutSplit, evaluatedCandidate);
  const holdoutPrecision = holdout.in_scope.metrics.point_precision;
  const holdoutRecall = holdout.in_scope.metrics.point_recall;
  const precisionMet = holdoutPrecision !== null && holdoutPrecision >= noiseEvaluationDesign.criteria.precision;
  const recallMet = holdoutRecall !== null && holdoutRecall >= noiseEvaluationDesign.criteria.recall;
  return {
    format: 'akidb-a-noise-evaluation-report-v3',
    candidates: noiseCandidates,
    candidates_sha256: candidateSha256,
    target_scope: targetScope,
    design_version: noiseEvaluationDesign.version,
    design_sha256: noiseEvaluationSha256,
    design: noiseEvaluationDesign,
    mode: trialCount === noiseEvaluationDesign.full_trials ? 'full'
      : trialCount === noiseEvaluationDesign.smoke_trials ? 'smoke' : 'custom',
    trials: trialCount,
    split_seeds: noiseEvaluationDesign.split_seeds,
    disjoint_check: disjoint,
    selected_candidate: selected,
    evaluated_candidate: evaluatedCandidate,
    fallback_to_default: fallbackUsed,
    selection,
    development,
    holdout,
    targets: {
      precision: noiseEvaluationDesign.criteria.precision,
      recall: noiseEvaluationDesign.criteria.recall,
      scope: targetScope,
      holdout_all_noise_levels: {
        precision: holdout.overall.metrics.point_precision,
        recall: holdout.overall.metrics.point_recall,
      },
      holdout: {
        precision: holdoutPrecision,
        recall: holdoutRecall,
        precision_met: precisionMet,
        recall_met: recallMet,
        met: !fallbackUsed && precisionMet && recallMet,
      },
    },
    resource_bounds: {
      series_per_split: developmentSplit.series.length,
      development_detector_calls: selection.evaluated.length * developmentSplit.series.length,
      holdout_detector_calls: holdoutSplit.series.length,
      native_database: false,
      external_traffic: false,
    },
    elapsed_ms: performance.now() - start,
  };
}

if (isEntry(import.meta)) {
  const { values } = parseArgs({ options: {
    smoke: { type: 'boolean' }, 'require-targets': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log('Usage: node bench/noise-evaluation.mjs [--smoke | --require-targets]\n\nEvaluate noisy seasonal detection on disjoint development and holdout splits.\nUse --require-targets to fail unless the full evaluation meets both holdout targets.');
  } else if (values.smoke && values['require-targets']) {
    console.error('--require-targets needs the full evaluation');
    process.exitCode = 2;
  } else {
    const start = performance.now();
    const report = runNoiseEvaluation({ smoke: values.smoke === true });
    console.log(JSON.stringify({ ...report, node: process.version, elapsed_ms: performance.now() - start }, null, 2));
    if (values['require-targets'] && (report.mode !== 'full' || !report.targets.holdout.met)) {
      console.error('AkiDB-A holdout targets missed', JSON.stringify(report.targets.holdout));
      process.exitCode = 1;
    }
  }
}
