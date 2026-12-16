// Licensed under the Apache License, Version 2.0.

import { requireModel } from './catalog.mjs';
import {
  AnalysisError, check, checkObservation, fields, freeze, identifier, items, names, periodOf, positive,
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
  fields(input, ['goal', 'dataset', 'metric', 'period', 'allowed_dimensions'],
    ['baseline_period', 'budget', 'include_document_evidence']);
  check(input.goal === 'diagnose_change' && identifier(input.dataset) && identifier(input.metric));
  check(grant && Array.isArray(grant.metrics) && Array.isArray(grant.dimensions), 'ACCESS_DENIED');
  const model = grant.dataset;
  requireModel(model);
  check(input.dataset === model.dataset && has(model.metrics, input.metric) &&
    grant.metrics.includes(input.metric), 'ACCESS_DENIED');
  const allowed = names(input.allowed_dimensions, Object.keys(model.dimensions), 'UNKNOWN_DIMENSION');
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
  const request = freeze({
    goal: input.goal, dataset: model.dataset, dataset_version: model.version, metric: input.metric,
    metric_version: version, aggregation, unit, period: period(input.period),
    snapshot: { id, observed_at, complete: true },
    ...(has(input, 'baseline_period') && { baseline_period: period(input.baseline_period) }),
    allowed_dimensions: allowed, budget, include_document_evidence: wantsDocuments,
    allow_ratio_contributions: aggregation === 'ratio_of_sums' && grant.allow_ratio_contributions === true,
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
  fields(result, ['outcome', 'manifest', 'claims', 'evidence', 'warnings']);
  check(result.outcome === 'insufficient_data' || result.outcome === (status === 'completed' ? 'verified' : 'partial'));
  const { queries, elapsed_ms, depth } = budget_usage;
  check(queries <= request.budget.max_queries && elapsed_ms <= request.budget.timeout_ms && depth <= request.budget.max_depth);
  const manifest = manifestOf(result.manifest, request);
  const operatorIndex = indexBy(manifest.operators, 'operator');
  const evidence = checkedList(result.evidence, entry => evidenceOf(entry, request, manifest, operatorIndex));
  const evidenceIndex = indexBy(evidence, 'evidence_id');
  const claims = checkedList(result.claims, entry => claimOf(entry, request, evidenceIndex));
  indexBy(claims, 'claim_id');
  check(result.outcome !== 'insufficient_data' || claims.length === 0);
  const warnings = checkedList(result.warnings, warning => {
    check(identifier(warning));
    return warning;
  });
  return { ...state, result: { outcome: result.outcome, manifest, claims, evidence, warnings } };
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
