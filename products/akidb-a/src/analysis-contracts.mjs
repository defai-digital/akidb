// Licensed under the Apache License, Version 2.0.

import { requireModel } from './catalog.mjs';
import {
  AnalysisError, check, checkObservation, date, fields, freeze, identifier, items, names, periodOf, positive,
} from './contract.mjs';

const budgets = {
  max_queries: 40, timeout_ms: 120_000, max_depth: 3, top_k: 10, max_candidate_dimensions: 5,
};
const budgetKeys = Object.keys(budgets);
const resolvedRequests = new WeakSet();
const errors = new Set(['ACCESS_DENIED', 'INCOMPLETE_SOURCE', 'INVALID_SOURCE', 'INVALID_RESULT',
  'INVALID_GRAIN', 'INVALID_RELATIONSHIP', 'LIMIT_EXCEEDED', 'OWNER_BUSY', 'TIMEOUT', 'EXECUTION_FAILED']);
export const isAnalysisSessionFailure = code => errors.has(code);
const sha256 = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const decimal = value => identifier(value) && /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(value);
const has = (object, key) => Object.hasOwn(object, key);
const unsigned = number => Number.isSafeInteger(number) && number >= 0;
const recordCopy = input => Object.fromEntries(Object.getOwnPropertyNames(input).map(key => [key, input[key]]));

function period(input) {
  fields(input, ['start', 'end_exclusive'], ['timezone']);
  return periodOf({ timezone: 'UTC', ...recordCopy(input) });
}

export const maxAnomalyBuckets = 1_000;
const dayMs = 86_400_000;
const monthNumber = day => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7));

function bucketDistance(start, end, bucket) {
  return bucket === 'day' ? (Date.parse(end) - Date.parse(start)) / dayMs
    : monthNumber(end) - monthNumber(start);
}

function bucketStart(day, bucket) {
  return date(day) && (bucket === 'day' || day.endsWith('-01'));
}

/** Enumerate an already validated, bounded anomaly window in UTC. */
export function anomalyBucketStarts(window, bucket) {
  check((bucket === 'day' || bucket === 'month') && bucketStart(window.start, bucket) &&
    bucketStart(window.end_exclusive, bucket) && window.start < window.end_exclusive);
  const count = bucketDistance(window.start, window.end_exclusive, bucket);
  check(count <= maxAnomalyBuckets, 'LIMIT_EXCEEDED');
  const cursor = new Date(window.start + 'T00:00:00Z');
  return Array.from({ length: count }, () => {
    const start = cursor.toISOString().slice(0, 10);
    if (bucket === 'day') cursor.setUTCDate(cursor.getUTCDate() + 1);
    else cursor.setUTCMonth(cursor.getUTCMonth() + 1);
    return start;
  });
}

function anomalyScope(model, input, assessment, baseline) {
  const time_dimension = input.time_dimension;
  const dimension = model.dimensions[time_dimension];
  const bucket = dimension.bucket;
  check((bucket === 'day' || bucket === 'month') && !dimension.relationship &&
    dimension.column === model.time_field);
  check(baseline.end_exclusive === assessment.start);
  check([baseline.start, assessment.start, assessment.end_exclusive].every(day => bucketStart(day, bucket)));
  check(bucketDistance(baseline.start, assessment.end_exclusive, bucket) <= maxAnomalyBuckets, 'LIMIT_EXCEEDED');
  const season_length = has(input, 'season_length') ? input.season_length : 1;
  check(positive(season_length) && season_length <= 366);
  return { time_dimension, bucket, season_length };
}

function sessionBudget(input, limits) {
  fields(input, [], budgetKeys);
  fields(limits, [], [...budgetKeys, 'max_rows', 'max_bytes']);
  return Object.fromEntries(budgetKeys.map(key => {
    const cap = has(limits, key) ? limits[key] : budgets[key];
    check(positive(cap), 'ACCESS_DENIED');
    const limit = Math.min(cap, budgets[key]);
    if (!has(input, key)) return [key, limit];
    check(positive(input[key]));
    check(input[key] <= limit, 'LIMIT_EXCEEDED');
    return [key, input[key]];
  }));
}

/** Resolve a data-only goal against the registration and permissions supplied by the host. */
export function validateAnalysisRequest(input, grant) {
  const anomaly = Object.getOwnPropertyDescriptor(input ?? {}, 'goal')?.value === 'discover_anomaly';
  const common = ['goal', 'dataset', 'metric', 'period'];
  if (anomaly) fields(input, [...common, 'baseline_period', 'time_dimension'], ['budget', 'season_length']);
  else fields(input, [...common, 'allowed_dimensions'], ['baseline_period', 'budget', 'include_document_evidence']);
  check((anomaly || input.goal === 'diagnose_change') && identifier(input.dataset) && identifier(input.metric));
  check(grant && Array.isArray(grant.metrics) && Array.isArray(grant.dimensions), 'ACCESS_DENIED');
  const model = grant.dataset;
  requireModel(model);
  check(input.dataset === model.dataset && has(model.metrics, input.metric) &&
    grant.metrics.includes(input.metric), 'ACCESS_DENIED');
  const selected = anomaly ? [input.time_dimension] : input.allowed_dimensions;
  const allowed = names(selected, Object.keys(model.dimensions), 'UNKNOWN_DIMENSION');
  check(allowed.every(name => grant.dimensions.includes(name)), 'ACCESS_DENIED');
  const budget = sessionBudget(has(input, 'budget') ? input.budget : {}, grant.budget ?? {});
  check(allowed.length <= budget.max_candidate_dimensions, 'LIMIT_EXCEEDED');
  const wantsDocuments = has(input, 'include_document_evidence') ? input.include_document_evidence : false;
  check(typeof wantsDocuments === 'boolean');
  check(!wantsDocuments || grant.allow_document_evidence === true, 'ACCESS_DENIED');
  const snapshot = grant.snapshot;
  check(snapshot?.complete === true, 'INCOMPLETE_SOURCE');
  const { id, observed_at } = snapshot;
  check(identifier(id), 'INVALID_SOURCE');
  checkObservation(observed_at);
  const { version, unit, aggregation } = model.metrics[input.metric];
  const assessment = period(input.period);
  const baseline = has(input, 'baseline_period') ? period(input.baseline_period) : undefined;
  const request = freeze({
    goal: input.goal, dataset: model.dataset, dataset_version: model.version, metric: input.metric,
    metric_version: version, aggregation, unit, period: assessment,
    snapshot: { id, observed_at, complete: true },
    ...(baseline && { baseline_period: baseline }),
    ...(anomaly && anomalyScope(model, input, assessment, baseline)),
    allowed_dimensions: allowed, budget, include_document_evidence: wantsDocuments,
    allow_ratio_contributions: !anomaly && aggregation === 'ratio_of_sums' && grant.allow_ratio_contributions === true,
  });
  resolvedRequests.add(request);
  return request;
}

function checkedList(value, parse) {
  return items(value, Number.MAX_SAFE_INTEGER).map(parse);
}

function indexBy(records, key) {
  const entries = new Map(records.map(record => [record[key], record]));
  check(entries.size === records.length);
  return entries;
}

function manifestOf(input, request) {
  fields(input, ['manifest_id', 'source', 'metric', 'plan_fingerprint', 'planner_version', 'operators'],
    ['replay_unavailable']);
  const { manifest_id, source, metric, plan_fingerprint, planner_version } = input;
  check(identifier(manifest_id) && sha256(plan_fingerprint) && positive(planner_version));
  fields(source, ['dataset', 'version', 'snapshot_id', 'observed_at', 'complete']);
  check(source.dataset === request.dataset && source.version === request.dataset_version &&
    source.snapshot_id === request.snapshot.id && source.observed_at === request.snapshot.observed_at &&
    source.complete === true);
  checkObservation(source.observed_at);
  fields(metric, ['metric', 'version']);
  check(metric.metric === request.metric && metric.version === request.metric_version);
  const operators = checkedList(input.operators, entry => {
    fields(entry, ['operator', 'version']);
    check(identifier(entry.operator) && positive(entry.version));
    return recordCopy(entry);
  });
  const replay = has(input, 'replay_unavailable');
  if (replay) check(identifier(input.replay_unavailable));
  return {
    manifest_id, source: recordCopy(source), metric: recordCopy(metric), plan_fingerprint, planner_version, operators,
    ...(replay && { replay_unavailable: input.replay_unavailable }),
  };
}

function documentReference(input) {
  fields(input, ['run_id', 'document_id', 'document_version', 'chunk_id',
    'start_offset', 'end_offset', 'content_hash']);
  check(identifier(input.run_id) && identifier(input.document_id) && identifier(input.chunk_id));
  check(sha256(input.document_version) && sha256(input.content_hash));
  check(unsigned(input.start_offset) && unsigned(input.end_offset) && input.end_offset > input.start_offset);
  return recordCopy(input);
}

function evidenceOf(input, request, manifest, operators) {
  const common = ['evidence_id', 'kind', 'manifest_ref'];
  const query = ['query_id', 'query_fingerprint', 'operator', 'operator_version'];
  fields(input, common, ['reference', ...query]);
  const documents = input.kind === 'document';
  fields(input, [...common, ...(documents ? ['reference'] : query)]);
  check(identifier(input.evidence_id) && input.manifest_ref === manifest.manifest_id);
  if (documents) {
    check(request.include_document_evidence);
    return { ...recordCopy(input), reference: documentReference(input.reference) };
  }
  check(input.kind === 'metric' && identifier(input.query_id) && sha256(input.query_fingerprint));
  check(identifier(input.operator) && positive(input.operator_version) &&
    operators.get(input.operator)?.version === input.operator_version);
  return recordCopy(input);
}

function claimOf(input, request, evidence) {
  fields(input, ['claim_id', 'type', 'group', 'delta', 'total_delta', 'contribution_share', 'unit',
    'evidence_ids', 'verification', 'causal_claim']);
  const additive = request.aggregation === 'count' || request.aggregation === 'sum';
  check(identifier(input.claim_id) && input.verification === 'reconciled' && input.causal_claim === false);
  check((additive && input.type === 'additive_contribution') ||
    (request.allow_ratio_contributions && input.type === 'ratio_contribution'));
  check(input.unit === request.unit && decimal(input.delta) && decimal(input.total_delta));
  check(input.contribution_share === null || Number.isFinite(input.contribution_share));
  fields(input.group, [], request.allowed_dimensions);
  const group = Object.fromEntries(Object.getOwnPropertyNames(input.group).map(key => {
    const value = input.group[key];
    check(value === null || value === '' || identifier(value));
    return [key, value];
  }));
  const evidence_ids = names(input.evidence_ids, [...evidence.keys()]);
  check(evidence_ids.some(id => evidence.get(id).kind === 'metric'));
  return { ...recordCopy(input), group, evidence_ids };
}

function phaseBuckets(length, seasonLength, offset) {
  return Math.ceil((length - offset) / seasonLength);
}

function maxAssessedSlots(baseline, assessment, season, available) {
  // Use the largest phase capacities as an upper bound while missing positions are unknown.
  const capacity = Array.from({ length: season }, (_, phase) => {
    if (phaseBuckets(baseline, season, phase) < 5) return 0;
    const offset = (phase + season - baseline % season) % season;
    return phaseBuckets(assessment, season, offset);
  });
  capacity.sort((a, b) => b - a);
  return capacity.slice(0, Math.floor(available / 5)).reduce((total, count) => total + count, 0);
}

function anomalySeriesOf(input, request, evidence) {
  fields(input, ['time_dimension', 'bucket', 'season_length', 'baseline_buckets', 'baseline_missing',
    'assessment_buckets', 'assessment_missing', 'assessed', 'anomalies', 'changes', 'evidence_ids']);
  const { time_dimension, bucket, season_length, baseline_buckets, baseline_missing,
    assessment_buckets, assessment_missing, assessed } = input;
  check(time_dimension === request.time_dimension && bucket === request.bucket && season_length === request.season_length);
  const { period: { start, end_exclusive }, baseline_period: baseline, budget } = request;
  check(baseline_buckets === bucketDistance(baseline.start, start, bucket) &&
    assessment_buckets === bucketDistance(start, end_exclusive, bucket));
  check(unsigned(baseline_missing) && baseline_missing <= baseline_buckets &&
    unsigned(assessment_missing) && assessment_missing <= assessment_buckets &&
    unsigned(assessed) && assessed <= assessment_buckets - assessment_missing);
  const available = baseline_buckets - baseline_missing;
  check(!assessed || assessed <= maxAssessedSlots(baseline_buckets, assessment_buckets, season_length, available));
  const inAssessment = day => bucketStart(day, bucket) && day >= start && day < end_exclusive;
  const validDirection = direction => direction === 'up' || direction === 'down';
  const reportedPhases = new Map();
  let reportedSamples = 0;

  const anomalies = items(input.anomalies, budget.top_k).map(anomaly => {
    fields(anomaly, ['period', 'observed', 'direction', 'score', 'phase_samples', 'baseline_median', 'baseline_mad']);
    const { period, observed, direction, score, phase_samples, baseline_median, baseline_mad } = anomaly;
    check(inAssessment(period) && decimal(observed) && validDirection(direction));
    const offset = bucketDistance(start, period, bucket);
    const phase = (baseline_buckets + offset) % season_length;
    const phaseCapacity = phaseBuckets(baseline_buckets, season_length, phase);
    check(positive(phase_samples) && phase_samples >= 5 && phase_samples <= Math.min(available, phaseCapacity));
    check(Number.isFinite(baseline_median) && Number.isFinite(baseline_mad) && baseline_mad >= 0);
    const value = Number(observed);
    check(Number.isFinite(value) && (direction === 'up' ? value > baseline_median : value < baseline_median));
    check(baseline_mad === 0 ? score === null : Number.isFinite(score) && (direction === 'up' ? score > 0 : score < 0));
    const previous = reportedPhases.get(phase);
    if (previous) {
      check(previous.phase_samples === phase_samples && previous.baseline_median === baseline_median &&
        previous.baseline_mad === baseline_mad);
    } else {
      reportedPhases.set(phase, anomaly);
      reportedSamples += phase_samples;
      check(reportedSamples <= available);
    }
    return recordCopy(anomaly);
  });
  indexBy(anomalies, 'period');

  const changes = items(input.changes, budget.top_k).map(change => {
    fields(change, ['start', 'confirmed_at', 'direction']);
    check(inAssessment(change.start) && inAssessment(change.confirmed_at) && change.start < change.confirmed_at &&
      validDirection(change.direction));
    return recordCopy(change);
  });
  indexBy(changes, 'start');
  check(anomalies.length <= assessed && changes.length <= assessed);

  const evidence_ids = names(input.evidence_ids, [...evidence.keys()]);
  check(evidence_ids.length === 2 && evidence_ids.every(id => evidence.get(id).kind === 'metric'));
  check(evidence.get(evidence_ids[0]).query_id !== evidence.get(evidence_ids[1]).query_id);
  return { time_dimension, bucket, season_length, baseline_buckets, baseline_missing,
    assessment_buckets, assessment_missing, assessed, anomalies, changes, evidence_ids };
}

function usageOf(input) {
  fields(input, ['queries', 'elapsed_ms', 'depth']);
  check(unsigned(input.queries) && unsigned(input.depth) && Number.isFinite(input.elapsed_ms) && input.elapsed_ms >= 0);
  return recordCopy(input);
}

function sessionOf(input, request) {
  const common = ['session_id', 'status', 'budget_usage'];
  fields(input, common, ['result', 'error']);
  const { session_id, status } = input;
  check(identifier(session_id));
  const budget_usage = usageOf(input.budget_usage);
  const state = { schema_version: 1, session_id, request, status, budget_usage };
  if (['queued', 'running', 'verifying'].includes(status)) {
    check(!has(input, 'result') && !has(input, 'error'));
    return state;
  }
  if (status === 'failed' || status === 'cancelled') {
    check(!has(input, 'result') && has(input, 'error'));
    check(status === 'cancelled' ? input.error === 'CANCELLED' : isAnalysisSessionFailure(input.error));
    return { ...state, error: input.error };
  }
  check((status === 'completed' || status === 'partial') && has(input, 'result') && !has(input, 'error'));
  const { result } = input;
  const anomaly = request.goal === 'discover_anomaly';
  fields(result, ['outcome', 'manifest', 'claims', 'evidence', 'warnings'], anomaly ? ['series'] : []);
  check(result.outcome === 'insufficient_data' || result.outcome === (status === 'completed' ? 'verified' : 'partial'));
  const { queries, elapsed_ms, depth } = budget_usage;
  check(queries <= request.budget.max_queries && elapsed_ms <= request.budget.timeout_ms && depth <= request.budget.max_depth);
  const manifest = manifestOf(result.manifest, request);
  const operatorIndex = indexBy(manifest.operators, 'operator');
  const evidence = checkedList(result.evidence, entry => evidenceOf(entry, request, manifest, operatorIndex));
  const evidenceIndex = indexBy(evidence, 'evidence_id');
  const claims = items(result.claims, anomaly ? 0 : Number.MAX_SAFE_INTEGER)
    .map(entry => claimOf(entry, request, evidenceIndex));
  indexBy(claims, 'claim_id');
  const insufficient = result.outcome === 'insufficient_data';
  check(!insufficient || claims.length === 0);
  if (anomaly && insufficient) check(status === 'completed');
  let series;
  if (has(result, 'series')) {
    check(queries >= 2);
    series = anomalySeriesOf(result.series, request, evidenceIndex);
    const outcome = series.assessed === 0 ? 'insufficient_data'
      : series.assessed === series.assessment_buckets ? 'verified' : 'partial';
    check(result.outcome === outcome);
  } else if (anomaly) {
    check(insufficient && queries === 0 && evidence.length === 0);
  }
  const warnings = checkedList(result.warnings, warning => {
    check(identifier(warning));
    return warning;
  });
  return { ...state, result: { outcome: result.outcome, manifest, claims, evidence, warnings,
    ...(series && { series }) } };
}

/** Check the shape of a session record built from a resolved request and already verified evidence. */
export function validateAnalysisSession(input, request) {
  try {
    check(resolvedRequests.has(request));
    return freeze(sessionOf(input, request));
  } catch (error) {
    if (error instanceof AnalysisError) throw new AnalysisError('INVALID_RESULT');
    throw error;
  }
}
