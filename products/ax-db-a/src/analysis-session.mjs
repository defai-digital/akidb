// Licensed under the Apache License, Version 2.0.

import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import {
  copyAnalysisGoal, isAnalysisSessionFailure, sessionPlan, validateAnalysisRequest, validateAnalysisSession,
} from './analysis-contracts.mjs';
import { claimGraph, resultFingerprint, sealAnalysisDraft } from './analysis-fingerprint.mjs';
import { createAnalysisHistory, evidenceContext, historyFor, preflight, replayContext } from './analysis-replay.mjs';
import { copyAnomalyMinimumDeviations, sealAnomalyResult } from './anomaly-method.mjs';
import { catalogPlan, requireModel } from './catalog.mjs';
import { copyComparisonDesign } from './comparison-contract.mjs';
import { AnalysisError, check, fields, identifier, positive } from './contract.mjs';
import { runDataQuality } from './data-quality.mjs';
import { runAnomalyDiscovery } from './discover-anomaly.mjs';
import { runDiagnosis } from './diagnosis.mjs';
import { createDiagnosisExecution } from './diagnosis-execution.mjs';
import { runGroupComparison } from './session-comparison.mjs';
import { checkPopulation, copyPopulationGate } from './population-gate.mjs';

const budgetFields = ['max_queries', 'timeout_ms', 'max_depth', 'top_k', 'max_candidate_dimensions'];
const activeStates = new Set(['queued', 'running', 'verifying']);

function coverageWarning(coverage, period, baseline) {
  if (!coverage) return 'COVERAGE_UNKNOWN';
  if (coverage.start > baseline.start || coverage.end_exclusive < period.end_exclusive) return 'OUTSIDE_COVERAGE';
}

/** Start a bounded analysis over the immutable snapshot certified by the host. */
export function startAnalysis(model, goal, host) {
  return beginAnalysis(model, goal, host);
}

/** Recompute a published, retained session with fresh authorization and reads. */
export async function replayAnalysis(model, session, host) {
  requireModel(model);
  const prior = historyFor(model, session);
  check(host?.retain_for_replay === true, 'REPLAY_UNAVAILABLE');
  return beginAnalysis(model, prior.receipt.input, host, prior);
}

/** Reauthorize the original catalog plan before returning evidence metadata. */
export async function getAnalysisEvidence(model, session, evidenceId, host) {
  requireModel(model);
  check(identifier(evidenceId), 'UNKNOWN_EVIDENCE');
  const prior = historyFor(model, session, evidenceId);
  return beginAnalysis(model, prior.receipt.input, host, prior);
}

async function beginAnalysis(model, goal, host, prior) {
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
  const retain = host.retain_for_replay;
  check(retain === undefined || typeof retain === 'boolean', 'ACCESS_DENIED');
  const comparison_design = comparison && copyComparisonDesign(host.comparison_design, model);
  const gate = !quality && !comparison && host.population_gate !== undefined && copyPopulationGate(host.population_gate, model);
  const minimumDeviations = host.anomaly_minimum_deviations;
  const anomalyMinimumDeviations = discovery && minimumDeviations !== undefined &&
    copyAnomalyMinimumDeviations(minimumDeviations, Object.keys(model.metrics));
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

  function cleanup() {
    clearTimeout(timer);
    parent?.[Symbol.dispose]();
  }

  async function authorize(plan, operation) {
    active();
    const stopped = Promise.withResolvers();
    const listener = addAbortListener(signal, () => stopped.reject(signal.reason));
    try {
      const current = await Promise.race([Promise.resolve().then(() => {
        active();
        return prior ? host.authorize(plan, signal, operation, prior.evidence ? evidenceContext : replayContext)
          : host.authorize(plan, signal, operation);
      }), stopped.promise]);
      active();
      return current;
    } catch {
      active();
      throw new AnalysisError('ACCESS_DENIED');
    } finally {
      listener[Symbol.dispose]();
    }
  }
  try {
    const grant = await authorize(permit.plan, 'analyze');
    active();
    const permitAccess = permit.authorize(permit.plan, grant);
    const constrained = permitAccess.constraints.some(item => item.column === model.time_field);
    const request = validateAnalysisRequest(input, {
      dataset: grant.dataset, metrics: grant.metrics, dimensions: grant.dimensions, profiles: grant.profiles,
      snapshot: constrained ? { ...grant.snapshot, coverage: undefined } : grant.snapshot,
      budget: { ...limits, timeout_ms: Math.min(bound(limits.timeout_ms), grant.budget.timeout_ms) },
      allow_ratio_contributions: allowRatio,
      ...(comparison && { comparison_design }),
      ...(gate && { population_gate: gate }),
      ...(anomalyMinimumDeviations && { anomaly_minimum_deviations: anomalyMinimumDeviations }),
    });
    const details = sessionPlan(request);
    let warning = coverageWarning(details.source.coverage, period, baseline_period ?? period);
    if (!warning && request.snapshot.observed_at.slice(0, 10) < period.end_exclusive) {
      warning = 'SNAPSHOT_BEFORE_ASSESSMENT_END';
    }
    const maxBytes = grant.budget.max_bytes;
    arm(request.budget.timeout_ms);
    active();
    if (prior) {
      await preflight(model, prior, permitAccess, grant, details, authorize);
      active();
      if (prior.evidence) {
        cleanup();
        return prior.evidence;
      }
    }

    const id = randomUUID();
    const history = createAnalysisHistory(model, input, permitAccess, grant, retain, prior);
    const manifest = { manifest_id: id + ':manifest', ...details, ...history.manifest };
    const execution = createDiagnosisExecution(model, request, host, manifest.manifest_id, signal, grant, history);
    const analyzeGoal = comparison ? runGroupComparison : quality ? runDataQuality : discovery ? runAnomalyDiscovery : runDiagnosis;
    const usage = () => ({ ...execution.usage(), elapsed_ms: performance.now() - started });
    const record = (status, detail) => validateAnalysisSession({
      session_id: id, status, budget_usage: usage(), ...detail,
    }, request);
    async function analyze() {
      const { remainingQueries } = execution;
      const options = { coverageWarning: warning, signal, remainingQueries };
      if (!request.population_gate) return analyzeGoal(model, request, execution.execute, options);
      // A withheld analysis never reaches the detector. Protect the reasons
      // for withholding it with the same check as a completed series.
      function withhold(warnings, evidence = [], population) {
        if (discovery) sealAnomalyResult(request, undefined, warnings);
        return { outcome: 'insufficient_data', evidence, warnings, claims: [], ...(population && { population }) };
      }
      if (warning) return withhold([warning]);
      const { passed, population, evidence, warnings } = await checkPopulation(request, execution.execute);
      active();
      if (!passed) return withhold(warnings, evidence, population);
      // A physical fallback can consume one of the two credits reserved
      // for the primary comparison. Retain only the certified population.
      const limited = () => withhold([...warnings, 'QUERY_BUDGET_LIMIT'], evidence, population);
      if (remainingQueries() < 2) return limited();
      let evaluated;
      try {
        evaluated = await analyzeGoal(model, request, execution.execute, { ...options, populationWarnings: warnings });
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
        const publication = { ...result, claim_graph: claimGraph(result), manifest };
        manifest.result_fingerprint = resultFingerprint(request, publication);
        sealAnalysisDraft(request, publication);
        const next = record(result.outcome === 'partial' ? 'partial' : 'completed', { result: publication });
        check(Buffer.byteLength(JSON.stringify(next)) <= maxBytes, 'LIMIT_EXCEEDED');
        active();
        history.publish(next);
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
