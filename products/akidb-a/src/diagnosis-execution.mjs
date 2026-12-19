// Licensed under the Apache License, Version 2.0.

import { analyze, analyzeRatioComponents, profileDataset } from './analysis.mjs';
import { replayContext } from './analysis-replay.mjs';
import { authorizeDataset } from './catalog.mjs';
import { AnalysisError, check, fields, names } from './contract.mjs';
import { digest, inheritRuntimeHost } from './runtime.mjs';

function pinnedAccess(model, request, plan, grant) {
  const access = authorizeDataset(model, plan, grant);
  const { snapshot_id, observed_at } = access.source;
  check(snapshot_id === request.snapshot.id && observed_at === request.snapshot.observed_at, 'INVALID_SOURCE');
  const identity = digest([
    access.workspace, access.constraints.map(digest).sort(), grant.snapshot.coverage, grant.reuse,
  ]);
  return { access, identity };
}

/** Execute one session's authorized catalog queries against its pinned owner scope. */
export function createDiagnosisExecution(model, request, host, manifestId, signal, initialGrant, history) {
  const started = performance.now();
  const controller = new AbortController();
  const activeSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const { max_queries, timeout_ms } = request.budget;
  // Keep the original planning boundary during replay, even when a
  // failed materialization no longer costs an extra database read.
  let charged = 0;
  let skipped = 0;
  let depth = 0;
  let running = false;
  let queryCapReached = false;
  const remainingQueries = () => max_queries - charged;
  function chargeQuery(code) {
    if (remainingQueries() === 0) {
      queryCapReached = true;
      throw new AnalysisError(code);
    }
    charged++;
  }

  const elapsed = () => performance.now() - started;
  function active() {
    if (!activeSignal.aborted && elapsed() >= timeout_ms) controller.abort(new AnalysisError('TIMEOUT'));
    if (activeSignal.aborted) {
      throw new AnalysisError(activeSignal.reason instanceof AnalysisError && activeSignal.reason.code === 'TIMEOUT'
        ? 'TIMEOUT' : 'CANCELLED');
    }
  }
  active();
  const queryPlan = { dataset: model.dataset, version: model.version, mode: 'exact', metrics: [request.metric] };
  const initialPlan = { ...queryPlan, group_by: request.time_dimension ? [request.time_dimension] : [],
    filters: [], budget: { max_rows: 1, timeout_ms: 1 } };
  const { identity } = pinnedAccess(model, request, initialPlan, initialGrant);
  const ownerRows = Math.min(10_000, initialGrant.budget.max_rows);
  const ownerTimeout = Math.min(60_000, initialGrant.budget.timeout_ms, timeout_ms);
  const timer = setTimeout(() => controller.abort(new AnalysisError('TIMEOUT')),
    Math.max(1, Math.ceil(timeout_ms - elapsed())));

  async function execute(period, groupBy, options = {}) {
    active();
    check(!running, 'OWNER_BUSY');
    const ratioComponents = options.ratioComponents === true;
    check(!ratioComponents || request.allow_ratio_contributions, 'ACCESS_DENIED');
    const profile = options.profile === true;
    const population = options.population === true;
    check(!population || (request.population_gate && !profile && !ratioComponents), 'ACCESS_DENIED');
    const metric = population ? request.population_gate.metric : request.metric;
    const quality = request.goal === 'profile_quality';
    check(!profile || quality, 'ACCESS_DENIED');
    const group_by = names(groupBy, population ? [request.population_gate.time_dimension] :
      quality && !profile ? [request.time_dimension] : request.allowed_dimensions);
    if (quality || population) check(group_by.length === 1, 'ACCESS_DENIED');
    let filters;
    if (options.path !== undefined) {
      check(!population && request.goal === 'diagnose_change' && request.drill_down && group_by.length === 1, 'ACCESS_DENIED');
      let ancestors;
      if (request.dimension_order === 'adaptive') {
        const provided = options.ancestors !== undefined ? options.ancestors : Object.keys(options.path);
        ancestors = names(provided, request.allowed_dimensions, 'INVALID_REQUEST');
        check(ancestors.length > 0 && ancestors.length < request.budget.max_depth, 'LIMIT_EXCEEDED');
        check(!ancestors.includes(group_by[0]), 'INVALID_REQUEST');
      } else {
        const level = request.allowed_dimensions.indexOf(group_by[0]);
        check(level > 0 && level < request.budget.max_depth, 'LIMIT_EXCEEDED');
        ancestors = request.allowed_dimensions.slice(0, level);
      }
      fields(options.path, ancestors);
      filters = ancestors.map(dimension => {
        const value = options.path[dimension];
        return value === null ? { dimension, op: 'is_null' } : { dimension, op: 'eq', value };
      });
    } else if (!population && request.drill_down && group_by.length) {
      if (request.dimension_order !== 'adaptive') {
        check(group_by[0] === request.allowed_dimensions[0], 'ACCESS_DENIED');
      }
    }
    const queryDepth = group_by.length + (filters?.length ?? 0);
    if (request.goal === 'compare_groups') {
      check(group_by.length === 2 && group_by[0] === request.group_dimension &&
        group_by[1] === request.unit_dimension, 'ACCESS_DENIED');
    } else check(group_by.length <= 1);
    check(queryDepth <= request.budget.max_depth);
    chargeQuery('LIMIT_EXCEEDED');
    depth = Math.max(depth, queryDepth);
    running = true;
    let readCount = 0;
    let grantFailure;
    let step;
    const guarded = inheritRuntimeHost(host, {
      signal: activeSignal,
      async authorize(plan, querySignal, operation) {
        const grant = history?.replay ? await host.authorize(plan, querySignal, operation, replayContext)
          : await host.authorize(plan, querySignal, operation);
        querySignal.throwIfAborted();
        active();
        try {
          const pinned = pinnedAccess(model, request, plan, grant);
          check(pinned.identity === identity, 'ACCESS_DENIED');
          const { access } = pinned;
          step = history?.approved(plan, operation, access, grant);
          // Reapply the original planning cost after the fresh authorization.
          // Keep internal budget/receipt errors out of the owner error mapper.
          if (step?.replayFallback) {
            chargeQuery('INVALID_RESULT');
            skipped++;
          }
          if (step?.replayLimit) {
            // No rows were observed. Retrying a now-available branch would
            // add new findings to a previously partial analysis.
            if (step.replayLimit === 'budget') {
              check(remainingQueries() === 0, 'INVALID_RESULT');
              queryCapReached = true;
            }
            skipped++;
            throw new AnalysisError('LIMIT_EXCEEDED');
          }
          const snapshot = { ...grant.snapshot };
          if (snapshot.coverage !== undefined) snapshot.coverage = { ...snapshot.coverage };
          return {
            ...grant, snapshot, budget: { ...grant.budget },
            ...(grant.reuse !== undefined && { reuse: { ...grant.reuse } }),
            // Replay from facts under normal runtime admission, bypassing
            // cached rows, cached integrity checks and materialized cells.
            ...(history?.replay && { reuse: undefined, rollups: undefined }),
            ...(grant.constraints !== undefined && { constraints: access.constraints }),
            read(sql, bindings, readSignal) {
              active();
              if (readCount++) {
                // analyze may fall back from a failed rollup to facts.
                chargeQuery('CAPACITY');
                step?.recordFallback();
              }
              return access.read(sql, bindings, readSignal);
            },
          };
        } catch (error) {
          if (error instanceof AnalysisError) grantFailure = error;
          throw error;
        }
      },
    });

    try {
      const budget = {
        max_rows: group_by.length ? ownerRows : 1,
        timeout_ms: ownerTimeout,
      };
      const run = ratioComponents ? analyzeRatioComponents : analyze;
      const result = profile ? await profileDataset(model, {
        dataset: model.dataset, version: model.version, mode: 'exact', period, field: group_by[0], budget,
      }, guarded) : await run(model, { ...queryPlan, metrics: [metric], period, group_by, budget,
        ...(filters && { filters }) }, guarded);
      active();
      const { source, plan } = result;
      check(source.dataset === request.dataset && source.version === request.dataset_version &&
        source.snapshot_id === request.snapshot.id && source.observed_at === request.snapshot.observed_at &&
        source.complete === true, 'INVALID_SOURCE');
      check(result.exact === true && (profile ? plan.field === group_by[0]
        : plan.metrics.length === 1 && plan.metrics[0] === metric), 'INVALID_RESULT');
      step?.observe(result);
      const query_fingerprint = digest([
        plan, source, result.schema, result.method, result.exact, ...(filters ? [filters] : []),
      ]);
      active();
      return { result, evidence: {
        evidence_id: result.query_id, kind: 'metric', manifest_ref: manifestId, query_id: result.query_id,
        window: period.start === request.period.start ? 'assessment' : 'baseline', dimension: group_by[0] ?? null,
        query_fingerprint, operator: population ? 'catalog_population' : profile ? 'catalog_profile' : 'catalog_aggregate',
        operator_version: 1,
      } };
    } catch (error) {
      active();
      if (grantFailure && error?.code === 'ACCESS_DENIED') throw grantFailure;
      if (error?.code === 'LIMIT_EXCEEDED') step?.recordLimit(queryCapReached);
      throw error;
    } finally {
      running = false;
    }
  }

  return {
    execute,
    remainingQueries,
    queryCapReached: () => queryCapReached,
    usage: () => ({ queries: charged - skipped, elapsed_ms: elapsed(), depth }),
    close() {
      clearTimeout(timer);
      controller.abort(new AnalysisError('CANCELLED'));
    },
  };
}
