// Licensed under the Apache License, Version 2.0.

import { isProxy } from 'node:util/types';
import { expectedWarnings } from './verified-grader.mjs';

// Convert a verified B4 session into the same business fields requested
// from the external workflows. Resolve parent IDs without the fixture.
export function projectAnswer({ status, error, result }) {
  if (!result) return { status, error };
  const { outcome, warnings, claims, remainders, quality, series } = result;
  const answer = { status, outcome, warnings };
  if (claims.length) {
    const groups = new Map(claims.map(item => [item.claim_id, item.group]));
    const contribution = ({ type, unit, verification, causal_claim, claim_id, parent_claim_id, evidence_ids, ...row }) =>
      parent_claim_id ? { ...row, parent_group: groups.get(parent_claim_id) } : row;
    answer.claims = claims.map(contribution);
    answer.remainders = (remainders ?? []).map(contribution);
  }
  if (quality) {
    const { evidence_ids, dimensions, ...population } = quality;
    answer.quality = { ...population, dimensions: dimensions.map(({ evidence_ids, ...row }) => row) };
  }
  if (series) {
    const { evidence_ids, method, trend, ...coverage } = series;
    answer.series = coverage;
    if (trend) {
      const { method, ...stats } = trend;
      answer.series.trend = stats;
    }
  }
  return answer;
}

function ownData(value, key) {
  const property = Object.getOwnPropertyDescriptor(value, key);
  return property?.enumerable === true && Object.hasOwn(property, 'value');
}

function keysMatch(actual, keys) {
  return actual !== null && typeof actual === 'object' && !isProxy(actual) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(actual)) &&
    Reflect.ownKeys(actual).length === keys.length && keys.every(key => ownData(actual, key));
}

function listMatches(actual, size) {
  if (isProxy(actual) || !Array.isArray(actual) || actual.length !== size ||
    Reflect.ownKeys(actual).length !== size + 1) return false;
  for (let index = 0; index < size; index++) if (!ownData(actual, index)) return false;
  return true;
}

function exact(actual, expected) {
  if (Array.isArray(expected)) {
    return listMatches(actual, expected.length) && expected.every((item, index) => exact(actual[index], item));
  }
  if (expected !== null && typeof expected === 'object') {
    const keys = Object.keys(expected);
    return keysMatch(actual, keys) && keys.every(key => exact(actual[key], expected[key]));
  }
  return Object.is(actual, expected);
}

function boundedValue(actual, expected, field, lower, upper) {
  return keysMatch(actual, [...Object.keys(expected), field]) &&
    Object.keys(expected).every(key => exact(actual[key], expected[key])) &&
    Number.isFinite(actual[field]) && lower <= actual[field] && actual[field] <= upper;
}

function seriesReason(actual, expected) {
  const { eligible, denominators, anomalies, changes, trend, ...coverage } = expected;
  const keys = [...Object.keys(coverage), 'anomalies', 'changes', ...(trend ? ['trend'] : [])];
  if (!keysMatch(actual, keys) || !Object.keys(coverage).every(key => exact(actual[key], coverage[key]))) {
    return 'SERIES_COVERAGE';
  }
  if (!listMatches(actual.anomalies, anomalies.length)) return 'ANOMALY_SET';
  const alerts = new Map();
  const alertKeys = ['period', 'observed', 'direction', 'phase_samples', 'baseline_median', 'baseline_mad', 'score'];
  for (let index = 0; index < actual.anomalies.length; index++) {
    const item = actual.anomalies[index];
    if (!keysMatch(item, alertKeys)) return 'ANOMALY_VALUE';
    if (typeof item.period !== 'string' || alerts.has(item.period)) return 'ANOMALY_SET';
    alerts.set(item.period, item);
  }
  const points = new Map(eligible.map(point => [point.period, point]));
  for (const alarm of anomalies) {
    const item = alerts.get(alarm.period);
    if (!item) return 'ANOMALY_SET';
    if (item.direction !== alarm.direction || item.observed !== alarm.observed) return 'ANOMALY_VALUE';
    const { phase_samples, baseline_median, baseline_mad, score_min, score_max } = points.get(alarm.period);
    if (!boundedValue(item, { ...alarm, phase_samples, baseline_median, baseline_mad }, 'score', score_min, score_max)) {
      return 'ANOMALY_SCORE';
    }
  }
  if (!exact(actual.changes, changes)) return 'CHANGE_POINTS';
  if (trend) {
    const { slope_min, slope_max, ...stats } = trend;
    if (!boundedValue(actual.trend, stats, 'slope_per_bucket', slope_min, slope_max)) return 'TREND';
  }
  return null;
}

function qualityReason(actual, expected) {
  const { dimensions, ...windows } = expected;
  if (!keysMatch(actual, [...Object.keys(windows), 'dimensions']) ||
    !Object.keys(windows).every(key => exact(actual[key], windows[key]))) return 'QUALITY_WINDOWS';
  return exact(actual.dimensions, dimensions) ? null : 'QUALITY_DIMENSIONS';
}

/** Grade the common JSON business answer for a trusted frozen fixture entry. */
export function gradeAnswer(entry, answer) {
  const { expected } = entry;
  const grade = reason => ({ correct: reason === null, reason });
  if (!keysMatch(answer, Object.keys(expected).filter(key => key !== 'queries'))) return grade('ANSWER_SHAPE');
  for (const [key, reason] of [['status', 'STATUS'], ['outcome', 'OUTCOME'], ['error', 'ERROR']]) {
    if (Object.hasOwn(expected, key) && !exact(answer[key], expected[key])) return grade(reason);
  }
  if (expected.warnings) {
    const required = expectedWarnings(expected);
    if (!listMatches(answer.warnings, required.size)) return grade('WARNINGS');
    const warnings = new Set();
    for (let index = 0; index < answer.warnings.length; index++) warnings.add(answer.warnings[index]);
    if (warnings.size !== required.size || !required.isSubsetOf(warnings)) {
      return grade('WARNINGS');
    }
  }
  for (const [key, setReason, valueReason] of [['claims', 'CLAIM_SET', 'CLAIM_VALUE'],
    ['remainders', 'REMAINDER_SET', 'REMAINDER_VALUE']]) {
    if (!expected[key]) continue;
    if (!listMatches(answer[key], expected[key].length)) return grade(setReason);
    if (!exact(answer[key], expected[key])) return grade(valueReason);
  }
  if (expected.series) {
    const reason = seriesReason(answer.series, expected.series);
    if (reason) return grade(reason);
  }
  if (expected.quality) return grade(qualityReason(answer.quality, expected.quality));
  return grade(null);
}
