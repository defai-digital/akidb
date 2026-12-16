// Licensed under the Apache License, Version 2.0.

import { createHash, randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { isAnalysisSessionFailure, validateAnalysisRequest, validateAnalysisSession } from './analysis-contracts.mjs';
import { catalogPlan, requireModel } from './catalog.mjs';
import { AnalysisError, check, fields, identifier, periodOf, positive } from './contract.mjs';
import { runAnomalyDiscovery } from './discover-anomaly.mjs';
import { runDiagnosis } from './diagnosis.mjs';
import { createDiagnosisExecution } from './diagnosis-execution.mjs';

const plannerVersion = 3;
const budgetFields = ['max_queries', 'timeout_ms', 'max_depth', 'top_k', 'max_candidate_dimensions'];
const activeStates = new Set(['queued', 'running', 'verifying']);

function analysisPeriod(span) {
  fields(span, ['start', 'end_exclusive'], ['timezone']);
  return periodOf({ start: span.start, end_exclusive: span.end_exclusive,
    timezone: Object.hasOwn(span, 'timezone') ? span.timezone : 'UTC' });
}

function coverageWarning(grant, timeField, constraints, period, baseline) {
  if (grant.snapshot.coverage === undefined || constraints.some(item => item.column === timeField)) {
    return 'COVERAGE_UNKNOWN';
  }
  let coverage;
  try {
    coverage = analysisPeriod(grant.snapshot.coverage);
  } catch {
    throw new AnalysisError('INVALID_SOURCE');
  }
  if (coverage.start > baseline.start || coverage.end_exclusive < period.end_exclusive) return 'OUTSIDE_COVERAGE';
}

/** Start a bounded analysis over the immutable snapshot certified by the host. */
export async function startAnalysis(model, input, host) {
  const started = performance.now();
  requireModel(model);
  const common = ['goal', 'dataset', 'metric', 'period', 'baseline_period'];
  fields(input, common, ['allowed_dimensions', 'time_dimension', 'season_length', 'budget', 'include_document_evidence']);
  const discovery = input.goal === 'discover_anomaly';
  check((discovery || input.goal === 'diagnose_change') && input.dataset === model.dataset && identifier(input.metric));
  fields(input, [...common, discovery ? 'time_dimension' : 'allowed_dimensions'],
    ['budget', discovery ? 'season_length' : 'include_document_evidence']);
  const period = analysisPeriod(input.period);
  const baseline_period = analysisPeriod(input.baseline_period);
  check(discovery ? period.start === baseline_period.end_exclusive : period.start >= baseline_period.end_exclusive);
  check(typeof host?.authorize === 'function', 'ACCESS_DENIED');
  check(!host.signal?.aborted, 'CANCELLED');
  const allowRatio = host.allow_ratio_contributions;
  check(allowRatio === undefined || typeof allowRatio === 'boolean', 'ACCESS_DENIED');
  if (Object.hasOwn(input, 'budget')) fields(input.budget, [], budgetFields);
  const limits = host.analysis_budget ?? {};
  fields(limits, [], budgetFields);
  if (Object.hasOwn(limits, 'timeout_ms')) check(positive(limits.timeout_ms), 'ACCESS_DENIED');
  const permit = catalogPlan(model, {
    dataset: model.dataset, version: model.version, mode: 'exact', metrics: [input.metric],
    group_by: discovery ? [input.time_dimension] : [], period, budget: { max_rows: 1, timeout_ms: 1 },
  });

  const controller = new AbortController();
  const { signal } = controller;
  const abort = code => controller.abort(new AnalysisError(code));
  const parent = host.signal && addAbortListener(host.signal, () => abort('CANCELLED'));
  let timer;
  let deadline;
  function arm(timeout) {
    clearTimeout(timer);
    deadline = started + timeout;
    timer = setTimeout(() => abort('TIMEOUT'), Math.max(1, Math.ceil(deadline - performance.now())));
  }
  function active() {
    if (performance.now() >= deadline) abort('TIMEOUT');
    signal.throwIfAborted();
  }
  const bound = limit => positive(limit) ? limit : 120_000;
  arm(Math.min(120_000, bound(input.budget?.timeout_ms), bound(limits.timeout_ms)));

  let stopAuthorization;
  const interrupted = new Promise((_, reject) => {
    stopAuthorization = () => reject(signal.reason);
    signal.addEventListener('abort', stopAuthorization, { once: true });
  });
  function cleanup() {
    clearTimeout(timer);
    parent?.[Symbol.dispose]();
  }

  try {
    let grant;
    try {
      grant = await Promise.race([Promise.resolve().then(() => {
        active();
        return host.authorize(permit.plan, signal, 'analyze');
      }), interrupted]);
    } catch {
      active();
      throw new AnalysisError('ACCESS_DENIED');
    } finally {
      signal.removeEventListener('abort', stopAuthorization);
    }
    active();
    const permitAccess = permit.authorize(permit.plan, grant);
    const request = validateAnalysisRequest({ ...input, period, baseline_period }, {
      dataset: grant.dataset, metrics: grant.metrics, dimensions: grant.dimensions, snapshot: grant.snapshot,
      budget: { ...limits, timeout_ms: Math.min(bound(limits.timeout_ms), grant.budget.timeout_ms) },
      allow_ratio_contributions: allowRatio,
    });
    if (!discovery) {
      check(request.allowed_dimensions.every(name => {
        const dimension = model.dimensions[name];
        return dimension.relationship || dimension.column !== model.time_field;
      }));
    }
    let warning = coverageWarning(grant, model.time_field, permitAccess.constraints, period, baseline_period);
    if (discovery && !warning && request.snapshot.observed_at.slice(0, 10) < period.end_exclusive) {
      warning = 'SNAPSHOT_BEFORE_ASSESSMENT_END';
    }
    const maxBytes = grant.budget.max_bytes;
    arm(request.budget.timeout_ms);
    active();

    const id = randomUUID();
    const manifestId = `${id}:manifest`;
    const manifest = {
      manifest_id: manifestId,
      source: { dataset: request.dataset, version: request.dataset_version, snapshot_id: request.snapshot.id,
        observed_at: request.snapshot.observed_at, complete: true },
      metric: { metric: request.metric, version: request.metric_version },
      plan_fingerprint: createHash('sha256').update(JSON.stringify(request)).digest('hex'),
      planner_version: plannerVersion,
      operators: [{ operator: 'catalog_aggregate', version: 1 }, {
        operator: discovery ? 'seasonal_mad' : request.allow_ratio_contributions ? 'symmetric_ratio_change' : 'additive_difference',
        version: 1,
      }],
      replay_unavailable: 'The host has not provided a retained replay source.',
    };
    const execution = createDiagnosisExecution(model, request, host, manifestId, signal, grant);
    const analyzeGoal = discovery ? runAnomalyDiscovery : runDiagnosis;
    const usage = () => ({ ...execution.usage(), elapsed_ms: performance.now() - started });
    const record = (status, detail) => validateAnalysisSession({
      session_id: id, status, budget_usage: usage(), ...detail,
    }, request);
    let state = record('queued');
    async function complete() {
      try {
        active();
        state = record('running');
        const result = await analyzeGoal(model, request, execution.execute, { coverageWarning: warning });
        active();
        state = record('verifying');
        const next = record(result.outcome === 'partial' ? 'partial' : 'completed', { result: { ...result, manifest } });
        check(Buffer.byteLength(JSON.stringify(next)) <= maxBytes, 'LIMIT_EXCEEDED');
        active();
        state = next;
      } catch (error) {
        const code = (signal.aborted ? signal.reason : error)?.code;
        state = code === 'CANCELLED' ? record('cancelled', { error: code })
          : record('failed', { error: isAnalysisSessionFailure(code) ? code : 'EXECUTION_FAILED' });
      } finally {
        cleanup();
        execution.close();
      }
      return state;
    }
    const result = Promise.resolve().then(complete);
    return Object.freeze({
      id, result,
      getStatus: () => activeStates.has(state.status) ? record(state.status) : state,
      cancel: () => { if (activeStates.has(state.status)) abort('CANCELLED'); },
    });
  } catch (error) {
    cleanup();
    throw error;
  }
}
