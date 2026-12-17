// Licensed under the Apache License, Version 2.0.

import { check, fields, items, positive } from './contract.mjs';
import { digest } from './runtime.mjs';

const anomalyProofs = new WeakMap();

// Bind the detector's projection of the authorized calendar slots before the
// session builds its publication. Each authorization resolves a new request.
// Retain only a digest of the findings and warnings, never source slots.
export function sealAnomalyResult(request, series, warnings) {
  check(!anomalyProofs.has(request), 'INVALID_RESULT');
  anomalyProofs.set(request, digest({ series, warnings }));
}

export function verifyAnomalyResult(request, series, warnings, required) {
  const expected = anomalyProofs.get(request);
  if (required || expected) check(digest({ series, warnings }) === expected);
}

export const seasonalMad = Object.freeze({
  name: 'seasonal_mad', version: 1, threshold: 3.5, shift_threshold: 2,
  change_window: 3, minimum_deviation: 0, minimum_samples: 5,
});

export function copyAnomalyMinimumDeviations(input, metrics) {
  fields(input, [], metrics);
  return Object.fromEntries(Object.getOwnPropertyNames(input).map(metric => {
    const value = input[metric];
    check(Number.isFinite(value) && value >= 0);
    return [metric, value];
  }));
}

export function createSeasonalMadMethod(baselineSlots, assessmentSlots, seasonLength,
  minimum_deviation = seasonalMad.minimum_deviation) {
  check(positive(seasonLength) && seasonLength <= 366);
  const phases = Array.from({ length: seasonLength }, (_, phase) => ({
    phase, baseline_samples: 0, assessment_samples: 0,
  }));
  for (const [index, value] of baselineSlots.entries()) {
    if (value !== null) phases[index % seasonLength].baseline_samples++;
  }
  for (const [index, value] of assessmentSlots.entries()) {
    if (value !== null) phases[(baselineSlots.length + index) % seasonLength].assessment_samples++;
  }
  return { ...seasonalMad, minimum_deviation, phases };
}

export function validateSeasonalMadMethod(input, series, assessmentOffset,
  { scoringStopped = false, minimum_deviation = seasonalMad.minimum_deviation } = {}) {
  const method = { ...seasonalMad, minimum_deviation };
  const settings = Object.keys(method);
  fields(input, [...settings, 'phases']);
  check(settings.every(key => input[key] === method[key]));
  const { season_length, baseline_buckets, baseline_missing, assessment_buckets, assessment_missing,
    assessed, anomalies, changes } = series;
  const { minimum_samples, threshold, change_window } = seasonalMad;
  const phase = offset => (baseline_buckets + offset) % season_length;
  const capacity = (length, offset) => Math.ceil((length - offset) / season_length);
  const unsigned = value => Number.isSafeInteger(value) && value >= 0;

  let baselineTotal = 0;
  let assessmentTotal = 0;
  let eligible = 0;
  const phases = items(input.phases, season_length).map((entry, index) => {
    fields(entry, ['phase', 'baseline_samples', 'assessment_samples']);
    const { baseline_samples, assessment_samples } = entry;
    check(entry.phase === index);
    const offset = (index + season_length - phase(0)) % season_length;
    check(unsigned(baseline_samples) && baseline_samples <= capacity(baseline_buckets, index));
    check(unsigned(assessment_samples) && assessment_samples <= capacity(assessment_buckets, offset));
    baselineTotal += baseline_samples;
    assessmentTotal += assessment_samples;
    if (baseline_samples >= minimum_samples) eligible += assessment_samples;
    return { phase: index, baseline_samples, assessment_samples };
  });
  check(phases.length === season_length);
  check(baselineTotal === baseline_buckets - baseline_missing &&
    assessmentTotal === assessment_buckets - assessment_missing);
  check(assessed === (scoringStopped ? 0 : eligible));
  check(assessed > 0 || (!anomalies.length && !changes.length));

  const offsetOf = period => {
    const offset = assessmentOffset(period);
    check(unsigned(offset) && offset < assessment_buckets);
    return offset;
  };
  const anomalySlots = new Map();
  const changeSlots = new Set();
  const observedSlots = new Set();
  for (const anomaly of anomalies) {
    const offset = offsetOf(anomaly.period);
    check(!anomalySlots.has(offset));
    anomalySlots.set(offset, anomaly.direction);
    observedSlots.add(offset);
    check(anomaly.phase_samples === phases[phase(offset)].baseline_samples);
    check(anomaly.baseline_mad === 0 ? anomaly.score === null :
      Number.isFinite(anomaly.score) && Math.abs(anomaly.score) > threshold);
  }
  for (const change of changes) {
    const start = offsetOf(change.start);
    const end = offsetOf(change.confirmed_at);
    check(end - start + 1 === change_window);
    for (let offset = start; offset <= end; offset++) {
      check(!changeSlots.has(offset));
      check(!anomalySlots.has(offset) || anomalySlots.get(offset) === change.direction);
      changeSlots.add(offset);
      observedSlots.add(offset);
    }
  }
  // Display truncation may omit findings. Published findings still require each
  // bucket they name to consume an eligible observation in its reported phase.
  const claimed = new Array(season_length).fill(0);
  for (const offset of observedSlots) {
    const index = phase(offset);
    const { baseline_samples, assessment_samples } = phases[index];
    check(baseline_samples >= minimum_samples && ++claimed[index] <= assessment_samples);
  }
  return { ...method, phases };
}
