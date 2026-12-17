// Licensed under the Apache License, Version 2.0.

import { createHash, randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import {
  copyAnalysisGoal, isAnalysisSessionFailure, validateAnalysisRequest, validateAnalysisSession,
} from './analysis-contracts.mjs';
import { catalogPlan, requireModel } from './catalog.mjs';
import { copyComparisonDesign } from './comparison-contract.mjs';
import { AnalysisError, check, fields, periodOf, positive } from './contract.mjs';
import { runDataQuality } from './data-quality.mjs';
import { runAnomalyDiscovery } from './discover-anomaly.mjs';
import { runDiagnosis } from './diagnosis.mjs';
import { createDiagnosisExecution } from './diagnosis-execution.mjs';
import { runGroupComparison } from './session-comparison.mjs';
import { checkPopulation, copyPopulationGate } from './population-gate.mjs';

const plannerVersion = 8;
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
export async function startAnalysis(model, goal, host) {
  const started = performance.now();
  requireModel(model);
  const input = copyAnalysisGoal(goal);
  const discovery = input.goal === 'discover_anomaly';
  const quality = input.goal === 'profile_quality';
  const comparison = input.goal === 'compare_groups';
  const { period, baseline_period } = input;
  check(input.dataset === model.dataset);
  if (!comparison) check(discovery || quality ? period.start === baseline_period.end_exclusive :
    period.start >= baseline_period.end_exclusive);
  check(typeof host?.authorize === 'function', 'ACCESS_DENIED');
  check(!host.signal?.aborted, 'CANCELLED');
  const allowRatio = host.allow_ratio_contributions;
  const comparison_design = comparison && copyComparisonDesign(host.comparison_design, model);
  const gate = !quality && !comparison && host.population_gate !== undefined && copyPopulationGate(host.population_gate, model);
  check(allowRatio === undefined || typeof allowRatio === 'boolean', 'ACCESS_DENIED');
  const hostLimits = host.analysis_budget ?? {};
  fields(hostLimits, [], budgetFields);
  const limits = Object.fromEntries(Object.getOwnPropertyNames(hostLimits).map(key => [key, hostLimits[key]]));
  if (Object.hasOwn(limits, 'timeout_ms')) check(positive(limits.timeout_ms), 'ACCESS_DENIED');
  const permit = catalogPlan(model, {
    dataset: model.dataset, version: model.version, mode: 'exact', metrics: [input.metric],
    group_by: discovery || quality ? [input.time_dimension] : [], period, budget: { max_rows: 1, timeout_ms: 1 },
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
    const request = validateAnalysisRequest(input, {
      dataset: grant.dataset, metrics: grant.metrics, dimensions: grant.dimensions, profiles: grant.profiles,
      snapshot: grant.snapshot,
      budget: { ...limits, timeout_ms: Math.min(bound(limits.timeout_ms), grant.budget.timeout_ms) },
      allow_ratio_contributions: allowRatio,
      ...(comparison && { comparison_design }),
      ...(gate && { population_gate: gate }),
    });
    let warning = coverageWarning(grant, model.time_field, permitAccess.constraints, period, baseline_period ?? period);
    if (!warning && request.snapshot.observed_at.slice(0, 10) < period.end_exclusive) {
      warning = 'SNAPSHOT_BEFORE_ASSESSMENT_END';
    }
    const maxBytes = grant.budget.max_bytes;
    arm(request.budget.timeout_ms);
    active();

    const id = randomUUID();
    const manifestId = `${id}:manifest`;
    const operators = comparison ? ['welch_t'] : quality ? ['catalog_profile', 'total_variation']
      : discovery ? ['seasonal_mad', 'seasonal_theil_sen']
      : [request.allow_ratio_contributions ? 'symmetric_ratio_change' : 'additive_difference'];
    if (request.drill_down) operators.push('ranked_drill_down');
    if (request.population_gate) operators.push('catalog_population');
    const manifest = {
      manifest_id: manifestId,
      source: { dataset: request.dataset, version: request.dataset_version, snapshot_id: request.snapshot.id,
        observed_at: request.snapshot.observed_at, complete: true },
      metric: { metric: request.metric, version: request.metric_version },
      plan_fingerprint: createHash('sha256').update(JSON.stringify(request)).digest('hex'),
      planner_version: plannerVersion,
      operators: ['catalog_aggregate', ...operators].map(operator => ({ operator, version: 1 })),
      replay_unavailable: 'The host has not provided a retained replay source.',
    };
    const execution = createDiagnosisExecution(model, request, host, manifestId, signal, grant);
    const analyzeGoal = comparison ? runGroupComparison : quality ? runDataQuality : discovery ? runAnomalyDiscovery : runDiagnosis;
    const usage = () => ({ ...execution.usage(), elapsed_ms: performance.now() - started });
    const record = (status, detail) => validateAnalysisSession({
      session_id: id, status, budget_usage: usage(), ...detail,
    }, request);
    async function analyze() {
      const remainingQueries = () => request.budget.max_queries - execution.usage().queries;
      const options = { coverageWarning: warning, signal, remainingQueries };
      if (!request.population_gate) return analyzeGoal(model, request, execution.execute, options);
      if (warning) return { outcome: 'insufficient_data', evidence: [], warnings: [warning], claims: [] };
      const { passed, population, evidence, warnings } = await checkPopulation(request, execution.execute);
      active();
      const withheld = { outcome: 'insufficient_data', population, evidence, warnings, claims: [] };
      if (!passed) return withheld;
      // A physical fallback can consume one of the two credits reserved
      // for the primary comparison. Retain only the certified population.
      const limited = () => ({ ...withheld, warnings: [...warnings, 'QUERY_BUDGET_LIMIT'] });
      if (remainingQueries() < 2) return limited();
      let evaluated;
      try {
        evaluated = await analyzeGoal(model, request, execution.execute, options);
      } catch (error) {
        if (error?.code === 'LIMIT_EXCEEDED' && execution.queryCapReached()) return limited();
        throw error;
      }
      return { ...evaluated, population, evidence: [...evidence, ...evaluated.evidence],
        warnings: [...new Set([...warnings, ...evaluated.warnings])] };
    }
    let state = record('queued');
    async function complete() {
      try {
        active();
        state = record('running');
        const result = await analyze();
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
