// Licensed under the Apache License, Version 2.0.

import { anomalyBucketStarts, gcd, maxAnomalyBuckets } from './analysis-contracts.mjs';
import { AnalysisError, check } from './contract.mjs';

const valid = condition => check(condition, 'INVALID_RESULT');
const absolute = value => value < 0n ? -value : value;

function count(text) {
  // Each SQL count is a DuckDB BIGINT. Calendar totals use exact arithmetic.
  valid(typeof text === 'string' && /^(0|[1-9]\d{0,18})$/.test(text));
  const value = BigInt(text);
  valid(value <= 9223372036854775807n);
  return value;
}

function population(result, starts, timeDimension, metric) {
  valid(result?.exact === true && Array.isArray(result.rows) && result.groups_evaluated === result.rows.length);
  const gaps = new Set(starts);
  let total = 0n;
  for (const row of result.rows) {
    valid(row && gaps.delete(row[timeDimension]));
    const frequency = count(row[metric]);
    valid(frequency > 0n);
    total += frequency;
  }
  return { buckets: starts.length, missing_buckets: gaps.size, row_count: String(total) };
}

function distribution(result, dimension, expectedPopulation) {
  const { profile, rows, exact } = result ?? {};
  valid(exact === true && profile?.field === dimension && profile.sampled === false && Array.isArray(rows));
  const size = count(profile.row_count);
  check(profile.row_count === expectedPopulation, 'INCOMPLETE_SOURCE');
  const frequencies = new Map();
  let total = 0n;
  for (const row of rows) {
    valid(row && (row.value === null || typeof row.value === 'string') && !frequencies.has(row.value));
    const frequency = count(row.frequency);
    valid(frequency > 0n);
    frequencies.set(row.value, frequency);
    total += frequency;
  }
  const missing = frequencies.get(null) ?? 0n;
  const distinct = frequencies.size - Number(frequencies.has(null));
  valid(total === size && profile.missing === String(missing) && profile.distinct === String(distinct));
  return { size, frequencies, summary: { row_count: String(size), missing: String(missing), distinct: String(distinct) } };
}

function distance(baseline, assessment) {
  // Total variation includes NULL as a category. Cross multiply before the
  // subtraction to preserve exactness for different population sizes.
  let difference = 0n;
  for (const [key, frequency] of baseline.frequencies) {
    difference += absolute(frequency * assessment.size -
      (assessment.frequencies.get(key) ?? 0n) * baseline.size);
  }
  for (const [key, frequency] of assessment.frequencies) {
    if (!baseline.frequencies.has(key)) difference += frequency * baseline.size;
  }
  const denominator = 2n * baseline.size * assessment.size;
  valid(denominator > 0n && difference <= denominator);
  const divisor = gcd(denominator, difference);
  return { method: 'total_variation', numerator: String(difference / divisor), denominator: String(denominator / divisor) };
}

/** Profile complete populations over adjacent, host-certified calendar windows. */
export async function runDataQuality(model, request, execute, { coverageWarning, remainingQueries } = {}) {
  const { time_dimension, bucket, metric, baseline_period, period, allowed_dimensions } = request;
  const evidence = [];
  const warnings = new Set();
  const finish = (outcome, quality) => ({
    outcome, claims: [], evidence, warnings: [...warnings], ...(quality && { quality }),
  });
  const definition = model.metrics[metric];
  if (definition.aggregation !== 'count' || Object.hasOwn(definition, 'filter')) {
    warnings.add('UNSUPPORTED_POPULATION_METRIC');
    return finish('insufficient_data');
  }
  if (coverageWarning) {
    warnings.add(coverageWarning);
    return finish('insufficient_data');
  }

  let plannedQueries = 0;
  const remaining = remainingQueries ?? (() => request.budget.max_queries - plannedQueries);
  check(remaining() >= 2, 'LIMIT_EXCEEDED');
  check(baseline_period.end_exclusive === period.start);
  const baselineStarts = anomalyBucketStarts(baseline_period, bucket);
  const assessmentStarts = anomalyBucketStarts(period, bucket);
  check(baselineStarts.length + assessmentStarts.length <= maxAnomalyBuckets, 'LIMIT_EXCEEDED');

  async function read(window, dimension, profile = false) {
    plannedQueries++;
    return execute(window, [dimension], profile ? { profile: true } : undefined);
  }
  function addEvidence(reply) {
    evidence.push(reply.evidence);
    for (const warning of reply.result.warnings) warnings.add(warning);
    return reply.evidence.evidence_id;
  }

  const before = await read(baseline_period, time_dimension);
  const after = await read(period, time_dimension);
  const baseline = population(before.result, baselineStarts, time_dimension, metric);
  const assessment = population(after.result, assessmentStarts, time_dimension, metric);
  const quality = { time_dimension, bucket, baseline, assessment, evidence_ids: [addEvidence(before), addEvidence(after)],
    dimensions: [] };
  if (baseline.missing_buckets || assessment.missing_buckets) warnings.add('MISSING_BUCKETS');
  if (baseline.row_count === '0') warnings.add('EMPTY_BASELINE');
  if (assessment.row_count === '0') warnings.add('EMPTY_ASSESSMENT');
  if (baseline.row_count === '0' || assessment.row_count === '0') return finish('insufficient_data', quality);

  let partial = false;
  for (const dimension of allowed_dimensions) {
    if (remaining() < 2) {
      warnings.add('QUERY_BUDGET_LIMIT');
      partial = true;
      break;
    }
    try {
      const left = await read(baseline_period, dimension, true);
      const baselineProfile = distribution(left.result, dimension, baseline.row_count);
      const right = await read(period, dimension, true);
      const assessmentProfile = distribution(right.result, dimension, assessment.row_count);
      const distribution_shift = distance(baselineProfile, assessmentProfile);
      quality.dimensions.push({ dimension, baseline: baselineProfile.summary, assessment: assessmentProfile.summary,
        distribution_shift, evidence_ids: [addEvidence(left), addEvidence(right)] });
      if (baselineProfile.summary.missing !== '0' || assessmentProfile.summary.missing !== '0') {
        warnings.add('MISSING_DIMENSION_VALUES');
      }
    } catch (error) {
      if (!(error instanceof AnalysisError) || error.code !== 'LIMIT_EXCEEDED') throw error;
      warnings.add('DIMENSION_PROFILE_LIMIT');
      partial = true;
    }
  }
  return finish(partial ? 'partial' : 'verified', quality);
}
