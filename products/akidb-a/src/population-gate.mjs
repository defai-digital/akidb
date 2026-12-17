// Licensed under the Apache License, Version 2.0.

import { anomalyBucketStarts, maxAnomalyBuckets } from './analysis-calendar.mjs';
import { AnalysisError, check, fields, identifier, items, positive } from './contract.mjs';

const maxBucketCount = 9_223_372_036_854_775_807n;
const coverageWarnings = ['COVERAGE_UNKNOWN', 'OUTSIDE_COVERAGE', 'SNAPSHOT_BEFORE_ASSESSMENT_END'];
const valid = condition => check(condition, 'INVALID_RESULT');

export function copyPopulationGate(input, model) {
  try {
    fields(input, ['metric', 'time_dimension', 'minimum_per_bucket']);
    const { metric, time_dimension, minimum_per_bucket } = input;
    check(identifier(metric) && identifier(time_dimension) && positive(minimum_per_bucket));
    const count = model.metrics[metric];
    const time = model.dimensions[time_dimension];
    check(count?.aggregation === 'count' && !count.filter);
    check(time && !time.relationship && time.column === model.time_field &&
      (time.bucket === 'day' || time.bucket === 'month'));
    return { metric, time_dimension, minimum_per_bucket };
  } catch {
    throw new AnalysisError('ACCESS_DENIED');
  }
}

function windows(request) {
  const { baseline_period, period, population_gate } = request;
  check(baseline_period.timezone === 'UTC' && period.timezone === 'UTC' && baseline_period.end_exclusive <= period.start);
  check(positive(population_gate.minimum_per_bucket));
  const before = anomalyBucketStarts(baseline_period, population_gate.bucket);
  const after = anomalyBucketStarts(period, population_gate.bucket);
  check(before.length + after.length <= maxAnomalyBuckets, 'LIMIT_EXCEEDED');
  return [before, after];
}

export function summarizePopulation(result, starts, { metric, time_dimension, minimum_per_bucket }) {
  valid(result?.exact === true && Array.isArray(result.rows) && result.groups_evaluated === result.rows.length);
  const remaining = new Set(starts);
  const floor = BigInt(minimum_per_bucket);
  let total = 0n;
  let low = 0;
  for (const row of items(result.rows, starts.length, 'INVALID_RESULT', 'INVALID_RESULT')) {
    valid(row && Object.hasOwn(row, time_dimension) && Object.hasOwn(row, metric) && remaining.delete(row[time_dimension]));
    const value = row[metric];
    valid(typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value));
    const rows = BigInt(value);
    valid(rows <= maxBucketCount);
    low += Number(rows < floor);
    total += rows;
  }
  return { buckets: starts.length, missing_buckets: remaining.size, low_buckets: low, row_count: String(total) };
}

function bothMeetFloor(baseline, assessment) {
  return [baseline, assessment].every(window => window.missing_buckets === 0 && window.low_buckets === 0);
}

function pair(ids, dimension, evidenceMap) {
  const evidenceIds = items(ids, 2);
  valid(evidenceIds.length === 2 && evidenceIds[0] !== evidenceIds[1]);
  const [before, after] = evidenceIds.map(id => evidenceMap.get(id));
  valid([before, after].every((item, index) => item?.kind === 'metric' &&
    identifier(item.evidence_id) && item.evidence_id === evidenceIds[index] && identifier(item.query_id) &&
    item.operator === 'catalog_population' && item.dimension === dimension));
  valid(before.window === 'baseline' && after.window === 'assessment' && before.query_id !== after.query_id);
  return evidenceIds;
}

/** Check the trusted bucket floor on two exact population queries. */
export async function checkPopulation(request, execute) {
  const gate = request.population_gate;
  const [baselineStarts, assessmentStarts] = windows(request);
  const before = await execute(request.baseline_period, [gate.time_dimension], { population: true });
  const baseline = summarizePopulation(before.result, baselineStarts, gate);
  const after = await execute(request.period, [gate.time_dimension], { population: true });
  const assessment = summarizePopulation(after.result, assessmentStarts, gate);
  const warnings = new Set();
  const evidence = [before.evidence, after.evidence];
  for (const { result } of [before, after]) {
    valid(Array.isArray(result.warnings));
    for (const warning of result.warnings) {
      valid(identifier(warning));
      warnings.add(warning);
    }
  }
  const entries = evidence.map(item => [item?.evidence_id, item]);
  const evidence_ids = pair(entries.map(([id]) => id), gate.time_dimension, new Map(entries));
  const enoughRows = bothMeetFloor(baseline, assessment);
  if (!enoughRows) warnings.add('INSUFFICIENT_POPULATION');
  return { population: { baseline, assessment, evidence_ids }, evidence, warnings: [...warnings],
    passed: enoughRows && !coverageWarnings.some(warning => warnings.has(warning)) };
}

function validateWindow(input, size, floor) {
  fields(input, ['buckets', 'missing_buckets', 'low_buckets', 'row_count']);
  const { buckets, missing_buckets, low_buckets, row_count } = input;
  valid(buckets === size && Number.isSafeInteger(missing_buckets) && Number.isSafeInteger(low_buckets) &&
    missing_buckets >= 0 && low_buckets >= 0 && low_buckets + missing_buckets <= buckets);
  valid((floor > 1n || low_buckets === 0) && typeof row_count === 'string' && /^(0|[1-9]\d{0,21})$/.test(row_count));
  const rows = BigInt(row_count);
  const low = BigInt(low_buckets);
  const healthy = BigInt(buckets - missing_buckets - low_buckets);
  // Every present bucket has at least one row, and healthy buckets reach the floor.
  valid(rows >= healthy * floor + low && rows <= healthy * maxBucketCount + low * (floor - 1n));
  return { buckets, missing_buckets, low_buckets, row_count };
}

/** Validate the published count summary and its two scoped evidence records. */
export function validatePopulation(input, request, evidenceMap) {
  fields(input, ['baseline', 'assessment', 'evidence_ids']);
  const [baselineStarts, assessmentStarts] = windows(request);
  const { time_dimension, minimum_per_bucket } = request.population_gate;
  const floor = BigInt(minimum_per_bucket);
  const baseline = validateWindow(input.baseline, baselineStarts.length, floor);
  const assessment = validateWindow(input.assessment, assessmentStarts.length, floor);
  const evidence_ids = pair(input.evidence_ids, time_dimension, evidenceMap);
  return { population: { baseline, assessment, evidence_ids }, passed: bothMeetFloor(baseline, assessment) };
}
