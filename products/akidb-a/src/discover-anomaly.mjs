// Licensed under the Apache License, Version 2.0.

import { anomalyBucketStarts, maxAnomalyBuckets } from './analysis-contracts.mjs';
import { check } from './contract.mjs';
import { detectAnomalies } from './series.mjs';
import { estimateSeasonalTrend } from './trend.mjs';

const valid = condition => check(condition, 'INVALID_RESULT');
const safeUnits = BigInt(Number.MAX_SAFE_INTEGER);

function toObservation(text, values) {
  valid(typeof text === 'string' && text.length <= 79 &&
    /^-?(0|[1-9]\d{0,38})(?:\.\d{1,38})?$/.test(text));
  const [integer, fraction = ''] = text.split('.');
  const units = BigInt(integer + fraction);
  if (units < -safeUnits || units > safeUnits) return null;
  const value = Number(text);
  // Even within the integer bound, conversion can change a fractional
  // value when the adjacent doubles are farther apart than its quantum.
  if (!Number.isFinite(value) || BigInt(value.toFixed(fraction.length).replace('.', '')) !== units) return null;

  const trimmed = fraction.replace(/0+$/, '');
  const exact = units === 0n ? '0' : trimmed ? integer + '.' + trimmed : integer;
  // A round trip at each input's own scale can still conceal a collision
  // when two observed decimals use different numbers of fractional digits.
  if (values.has(value) && values.get(value) !== exact) return null;
  values.set(value, exact);
  return value === 0 ? 0 : value;
}

function observations(result, starts, timeDimension, metric, values) {
  valid(result?.exact === true && Array.isArray(result.rows) && result.groups_evaluated === result.rows.length);
  const slots = new Map(starts.map(start => [start, { observed: null, value: null, present: false }]));
  let unavailable = false;
  for (const row of result.rows) {
    valid(row && typeof row === 'object' && Object.hasOwn(row, timeDimension) && Object.hasOwn(row, metric));
    const slot = slots.get(row[timeDimension]);
    valid(slot && !slot.present);
    slot.present = true;
    slot.observed = row[metric];
    if (slot.observed === null) continue;
    slot.value = toObservation(slot.observed, values);
    if (slot.value === null) unavailable = true;
  }
  const ordered = [...slots.values()];
  return {
    observed: ordered.map(slot => slot.observed), values: ordered.map(slot => slot.value),
    missing: ordered.filter(slot => slot.observed === null).length, unavailable,
  };
}

function rankAnomalies(left, right) {
  const score = item => item.score === null ? -1 : Math.abs(item.score);
  return score(right) - score(left) || left.index - right.index;
}

/** Compare immutable calendar buckets against a fixed historical reference. */
export async function runAnomalyDiscovery(model, request, execute, { coverageWarning, signal } = {}) {
  const { time_dimension, bucket, season_length, baseline_period, period, metric } = request;
  const evidence = [];
  const warnings = new Set();
  const finish = (outcome, series) => ({
    outcome, claims: [], evidence, warnings: [...warnings], ...(series && { series }),
  });
  if (!['count', 'sum', 'ratio_of_sums'].includes(model.metrics[metric].aggregation)) {
    warnings.add('UNSUPPORTED_SERIES_METRIC');
    return finish('insufficient_data');
  }
  if (coverageWarning) {
    warnings.add(coverageWarning);
    return finish('insufficient_data');
  }

  const { max_queries, top_k } = request.budget;
  check(max_queries >= 2, 'LIMIT_EXCEEDED');
  check(baseline_period.end_exclusive === period.start);
  const baselineStarts = anomalyBucketStarts(baseline_period, bucket);
  const assessmentStarts = anomalyBucketStarts(period, bucket);
  check(baselineStarts.length + assessmentStarts.length <= maxAnomalyBuckets, 'LIMIT_EXCEEDED');

  const values = new Map();
  async function query(window, starts) {
    const reply = await execute(window, [time_dimension]);
    const checked = observations(reply.result, starts, time_dimension, metric, values);
    evidence.push(reply.evidence);
    for (const warning of reply.result.warnings) warnings.add(warning);
    return checked;
  }
  const baseline = await query(baseline_period, baselineStarts);
  const assessment = await query(period, assessmentStarts);
  const series = {
    time_dimension, bucket, season_length, baseline_buckets: baselineStarts.length,
    baseline_missing: baseline.missing, assessment_buckets: assessmentStarts.length,
    assessment_missing: assessment.missing, assessed: 0, anomalies: [], changes: [],
    evidence_ids: evidence.map(entry => entry.evidence_id),
  };

  if (baseline.missing || assessment.missing) warnings.add('MISSING_OBSERVATIONS');
  if (warnings.has('OUTSIDE_COVERAGE') || warnings.has('COVERAGE_UNKNOWN')) {
    return finish('insufficient_data', series);
  }
  if (baseline.unavailable || assessment.unavailable) {
    warnings.add('UNSAFE_SERIES_VALUE');
    return finish('insufficient_data', series);
  }

  const analysis = detectAnomalies({ baseline: baseline.values, values: assessment.values, season_length });
  for (const warning of analysis.warnings) warnings.add(warning);
  series.assessed = analysis.assessed;
  if (!series.assessed) return finish('insufficient_data', series);

  const trend = await estimateSeasonalTrend(assessment.values, baselineStarts.length,
    analysis.phases.map(phase => phase.n), signal);
  if (trend) {
    const { first_index, last_index, ...summary } = trend;
    series.trend = { ...summary, first_period: assessmentStarts[first_index], last_period: assessmentStarts[last_index] };
  }
  if (analysis.anomalies.length > top_k || analysis.changes.length > top_k) warnings.add('TOP_K_TRUNCATED');
  if (!analysis.anomalies.length && !analysis.changes.length && !trend?.slope_per_bucket) warnings.add('NO_FINDINGS');
  series.anomalies = analysis.anomalies.toSorted(rankAnomalies).slice(0, top_k).map(item => {
    const phase = analysis.phases[item.phase];
    return { period: assessmentStarts[item.index], observed: assessment.observed[item.index],
      direction: item.direction, score: item.score, phase_samples: phase.n,
      baseline_median: phase.median, baseline_mad: phase.mad };
  });
  series.changes = analysis.changes.slice(0, top_k).map(({ start, confirmed_at, direction }) => ({
    start: assessmentStarts[start], confirmed_at: assessmentStarts[confirmed_at], direction,
  }));
  return finish(series.assessed < series.assessment_buckets ? 'partial' : 'verified', series);
}
