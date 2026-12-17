// Licensed under the Apache License, Version 2.0.

import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { isDeepStrictEqual as equal } from 'node:util';
import * as sales from './verified-fixtures.mjs';

const { definition, policy } = sales;
const require = createRequire(import.meta.url);

export const pinnedFixture = '54562e266193434dfa0d96cb30ace9156232c4fe502a1a1cc2ed6e61e5b8f35d';
export const pinnedPreview = '87dd55218642e639a9d2e8d2c36a9bbf05f4493f7d7b3db1254c7cd44f919b73';

const id = value => typeof value === 'string' && value.length > 0;
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

// The runner, blinded handoff and capture can only select a built-in,
// pinned fixture. Never use an operator field as a file or module name.
export function salesFixture(preview = false) {
  if (typeof preview !== 'boolean') throw new Error('INVALID_FIXTURE');
  const fixture = preview ? require('./preview-fixtures.mjs') : sales;
  const { cases, seed, seedSql, fixtureSha256: sha256, fixtureVersion: version } = fixture;
  if (sha256 !== (preview ? pinnedPreview : pinnedFixture)) throw new Error('FIXTURE_CHANGED');
  if (preview && (version !== 'akidb-a-verified-preview-v1' || cases.length !== 188 ||
      cases.filter(entry => entry.cohort === 'answerable').length !== 168 ||
      cases.filter(entry => entry.cohort === 'negative').length !== 20)) {
    throw new Error('FIXTURE_CHANGED');
  }
  return { preview, cases, seed, seedSql, identity: { version, sha256 } };
}

const fieldsMatch = (actual, expected) => actual != null &&
  Object.entries(expected).every(([key, value]) => equal(actual[key], value));
const exactFields = (actual, expected, extra = []) => fieldsMatch(actual, expected) &&
  equal(new Set(Object.keys(actual)), new Set([...Object.keys(expected), ...extra]));
const inRange = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;

// Independent implementation of the planner's typed canonical encoding for
// JSON receipts. Array indices and length are part of the hashed data.
function hash(value) {
  function encode(item) {
    if (item === null) return ['null'];
    if (typeof item !== 'object') return [typeof item, Object.is(item, -0) ? '-0' : String(item)];
    const keys = Object.keys(item);
    if (Array.isArray(item)) keys.push('length');
    return [Array.isArray(item) ? 'array' : 'object', keys.sort().map(key => [key, encode(item[key])])];
  }
  return createHash('sha256').update(JSON.stringify(encode(value))).digest('hex');
}

function checkPlan({ request, result }, { goal, grant, allow_ratio_contributions }) {
  const utc = window => window && { ...window, timezone: 'UTC' };
  const metric = definition.metrics[goal.metric];
  const { coverage, ...snapshot } = grant.snapshot;
  const allowed = goal.allowed_dimensions ?? [goal.time_dimension];
  const budget = { max_queries: 40, timeout_ms: policy.budget.timeout_ms, max_depth: 3, top_k: 10,
    max_candidate_dimensions: 5, ...goal.budget };
  if (!equal(request, {
    ...goal, budget, period: utc(goal.period), baseline_period: utc(goal.baseline_period),
    dataset_version: definition.version, snapshot, metric_version: metric.version,
    aggregation: metric.aggregation, unit: metric.unit, include_document_evidence: false,
    allow_ratio_contributions, allowed_dimensions: allowed, ...(goal.time_dimension && { bucket: 'day' }),
    ...(goal.goal === 'discover_anomaly' && { season_length: goal.season_length ?? 1 }),
  })) return false;
  const { source, semantics, planner_version, operators, plan_fingerprint } = result.manifest;
  const dimensions = [...new Set([...allowed, ...(goal.time_dimension ? [goal.time_dimension] : [])])].map(dimension => {
    const { column, version, bucket } = definition.dimensions[dimension];
    return { dimension, version, nullable: definition.columns[column].nullable, ...(bucket && { bucket }) };
  });
  const expected = { grain: { scope: 'workspace', key_count: 1 }, dimensions, unit: metric.unit, timezone: 'UTC',
    aggregation: metric.aggregation, nulls: 'sql_aggregate', division_by_zero: 'null',
    ...(goal.goal === 'diagnose_change' && { ranking: { order: 'absolute_contribution_desc',
      tie_break: 'utf16_asc_nulls_last', prefer_visible: Boolean(goal.drill_down && allow_ratio_contributions) } }) };
  return equal(source.coverage, utc(coverage) ?? null) && equal(semantics, expected) &&
    hash({ request, details: { source, metric: result.manifest.metric, semantics, planner_version, operators } }) === plan_fingerprint;
}

function verifyGraph({ request, result }) {
  const { manifest_id, result_fingerprint, replay_unavailable, ...manifest } = result.manifest;
  const evidence = result.evidence.map(({ query_id, evidence_id, manifest_ref, ...query }) => query);
  const position = new Map(result.evidence.map(({ evidence_id }, i) => [evidence_id, i]));
  const view = structuredClone({ ...result, manifest, evidence });
  const wanted = [];
  function node(record, path, claim_id, operator, parent_claim_id) {
    const evidence_indices = record.evidence_ids.map(id => position.get(id));
    wanted.push({ claim_id, path, operator, evidence_indices, ...(parent_claim_id && { parent_claim_id }) });
    record.evidence_ids = evidence_indices;
  }
  const change = request.allow_ratio_contributions ? 'symmetric_ratio_change' : 'additive_difference';
  for (const key of ['claims', 'remainders']) {
    for (const [i, record] of (view[key] ?? []).entries()) {
      node(record, '/' + key + '/' + i, record.claim_id, change, record.parent_claim_id);
    }
  }
  if (view.series) {
    const links = { evidence_ids: view.series.evidence_ids };
    node(view.series, '/series', 'series', 'seasonal_mad');
    if (view.series.trend) node(links, '/series/trend', 'trend', 'seasonal_theil_sen', 'series');
  }
  if (view.quality) {
    node(view.quality, '/quality', 'quality', 'catalog_aggregate');
    view.quality.dimensions.forEach((row, i) =>
      node(row, '/quality/dimensions/' + i, 'quality-' + i, 'total_variation', 'quality'));
  }
  if (!equal(view.claim_graph, wanted)) return 'CLAIM_GRAPH';
  if (hash({ request, result: view }) !== result_fingerprint) return 'RESULT_FINGERPRINT';
  return null;
}

function detectionCounts(expected, actual) {
  const positive = new Set(expected.anomalies.map(alarm => alarm.period));
  const reported = new Set((Array.isArray(actual?.anomalies) ? actual.anomalies : []).map(alarm => alarm?.period));
  const counts = { tp: 0, fp: 0, fn: 0, tn: 0 };
  for (const { period } of expected.eligible) {
    counts[positive.has(period) ? (reported.has(period) ? 'tp' : 'fn') : (reported.has(period) ? 'fp' : 'tn')]++;
    reported.delete(period);
  }
  // Unassessable slots never enlarge the negative population. Still charge
  // any invented predictions against precision and fail the task.
  if (reported.size) counts.out_of_scope = reported.size;
  return counts;
}

function seriesReason(series, expected, goal) {
  const { eligible, denominators, anomalies, changes, trend, ...coverage } = expected;
  if (!exactFields(series, coverage, ['anomalies', 'changes', 'method', 'evidence_ids',
    ...(trend ? ['trend'] : [])])) return 'SERIES_COVERAGE';
  if (!Array.isArray(series.anomalies) || series.anomalies.length !== anomalies.length) return 'ANOMALY_SET';
  const actual = new Map(series.anomalies.map(alarm => [alarm?.period, alarm]));
  if (actual.size !== anomalies.length) return 'ANOMALY_SET';
  const points = new Map(eligible.map(point => [point.period, point]));
  for (const alarm of anomalies) {
    const reported = actual.get(alarm.period);
    if (!fieldsMatch(reported, alarm)) return 'ANOMALY_VALUE';
    const { phase_samples, baseline_median, baseline_mad, score_min, score_max } = points.get(alarm.period);
    if (!exactFields(reported, { ...alarm, phase_samples, baseline_median, baseline_mad }, ['score']) ||
      !inRange(reported.score, score_min, score_max)) return 'ANOMALY_SCORE';
  }
  if (!equal(series.changes, changes)) return 'CHANGE_POINTS';
  if (trend) {
    const { slope_min, slope_max, ...stats } = trend;
    if (!exactFields(series.trend, { ...stats, method: 'seasonal_theil_sen' }, ['slope_per_bucket']) ||
      !inRange(series.trend.slope_per_bucket, slope_min, slope_max)) return 'TREND';
  } else if (series.trend !== undefined) return 'TREND';

  return equal(series.method, expectedMethod(expected, goal)) ? null : 'SERIES_METHOD';
}

// The holdout uses day buckets and complete reference phases for series with
// eligible points. Its only unassessed series use a single phase.
export function expectedMethod(expected, goal) {
  const { season_length, baseline_buckets, baseline_missing, assessment_buckets, assessment_missing, eligible } = expected;
  const phases = Array.from({ length: season_length }, (_, phase) => ({
    phase, baseline_samples: Math.ceil((baseline_buckets - phase) / season_length), assessment_samples: 0,
  }));
  if (season_length === 1) {
    phases[0].baseline_samples -= baseline_missing;
    phases[0].assessment_samples = assessment_buckets - assessment_missing;
  } else {
    const start = Date.parse(goal.period.start);
    for (const { period } of eligible) {
      const offset = (Date.parse(period) - start) / 86_400_000;
      phases[(baseline_buckets + offset) % season_length].assessment_samples++;
    }
  }
  return { name: 'seasonal_mad', version: 1, threshold: 3.5, shift_threshold: 2,
    change_window: 3, minimum_deviation: 0, minimum_samples: 5, phases };
}

function qualityReason(quality, expected) {
  const { dimensions, ...population } = expected;
  if (!exactFields(quality, population, ['dimensions', 'evidence_ids'])) return 'QUALITY_WINDOWS';
  if (!Array.isArray(quality.dimensions) || quality.dimensions.length !== dimensions.length ||
    !dimensions.every((dimension, index) =>
      exactFields(quality.dimensions[index], dimension, ['evidence_ids']))) return 'QUALITY_DIMENSIONS';
  return null;
}

export function expectedWarnings(expected) {
  const warnings = new Set(expected.warnings);
  const { quality, series } = expected;
  if (quality) {
    if (quality.baseline.row_count === '0' || quality.assessment.row_count === '0') warnings.add('EMPTY_POPULATION');
    if (quality.dimensions.some(item => item.baseline.missing !== '0' || item.assessment.missing !== '0')) {
      warnings.add('MISSING_DIMENSION_VALUES');
    }
  }
  if (series) {
    if (series.baseline_missing || series.assessment_missing) warnings.add('MISSING_OBSERVATIONS');
    if (series.assessed === 0 && !warnings.has('UNSAFE_SERIES_VALUE')) warnings.add('NO_ASSESSABLE_OBSERVATIONS');
  }
  return warnings;
}

function claimReason(result, entry) {
  const { claims, remainders = [] } = result;
  const { expected, goal } = entry;
  const listed = expected.claims ?? [];
  const omitted = expected.remainders ?? [];
  if (!Array.isArray(claims) || claims.length !== listed.length) return 'CLAIM_SET';
  if (!Array.isArray(remainders) || remainders.length !== omitted.length) return 'REMAINDER_SET';
  const metric = definition.metrics[goal.metric];
  const common = { type: metric.aggregation === 'ratio_of_sums' ? 'ratio_contribution' : 'additive_contribution',
    unit: metric.unit, verification: 'reconciled', causal_claim: false };
  const ids = new Set();
  const groups = new Map();
  const groupKey = group => JSON.stringify(Object.entries(group).toSorted());
  function review(actual, oracle, reason) {
    const { parent_group, ...values } = oracle;
    if (!exactFields(actual, { ...values, ...common }, ['claim_id', 'evidence_ids',
      ...(parent_group ? ['parent_claim_id'] : [])])) return reason;
    if (!id(actual.claim_id) || ids.has(actual.claim_id)) return 'CLAIM_ID';
    ids.add(actual.claim_id);
    if (parent_group ? !groups.has(groupKey(parent_group)) ||
      actual.parent_claim_id !== groups.get(groupKey(parent_group)) : actual.parent_claim_id !== undefined) return 'CLAIM_PARENT';
    if (oracle.group) groups.set(groupKey(oracle.group), actual.claim_id);
    if (oracle.group ? actual.dimension !== undefined || actual.omitted_groups !== undefined : actual.group !== undefined) return reason;
    return null;
  }
  for (const [index, claim] of listed.entries()) {
    const issue = review(claims[index], claim, 'CLAIM_VALUE');
    if (issue) return issue;
  }
  for (const [index, remainder] of omitted.entries()) {
    const issue = review(remainders[index], remainder, 'REMAINDER_VALUE');
    if (issue) return issue;
  }
  return null;
}

// Rebuild the public plan and redacted predicate shape from the independent
// sales fixture. A wrong branch cannot pass by hashing its own output.
function expectedQueryFingerprint(entry, dimension, window) {
  const { goal, grant: { snapshot } } = entry;
  const profile = goal.goal === 'profile_quality' && dimension !== goal.time_dimension;
  const dimDef = dimension && definition.dimensions[dimension];
  const colDef = dimDef && definition.columns[dimDef.column];
  const metricDef = definition.metrics[goal.metric];
  const level = goal.drill_down ? goal.allowed_dimensions.indexOf(dimension) : 0;
  let path = [];
  if (level > 0) {
    const { group } = entry.expected.claims.find(claim => Object.keys(claim.group).length === level);
    path = goal.allowed_dimensions.slice(0, level).map(name => group[name] === null
      ? { dimension: name, op: 'is_null' } : { dimension: name, op: 'eq', value: group[name] });
  }
  const filters = path.map(({ dimension, op }) => ({ dimension, op }));
  const period = window === 'baseline' ? goal.baseline_period : goal.period;
  const publicPlan = {
    dataset: goal.dataset, version: definition.version, mode: 'exact', filters,
    budget: { timeout_ms: policy.budget.timeout_ms, max_rows: dimension ? policy.budget.max_rows : 1 },
    period: { ...period, timezone: 'UTC' },
    ...(profile ? { field: dimension } : { metrics: [goal.metric], group_by: dimension ? [dimension] : [], grouping: 'detail' }),
  };
  const dimensions = {};
  if (dimension) dimensions[dimension] = dimDef.version;
  for (const item of path) dimensions[item.dimension] = definition.dimensions[item.dimension].version;
  const source = {
    dataset: goal.dataset, version: definition.version, complete: true, snapshot_id: snapshot.id,
    observed_at: snapshot.observed_at, relationships: {}, dimensions,
    metrics: profile ? {} : { [goal.metric]: metricDef.version },
  };
  let schema;
  let method;
  if (profile) {
    schema = [{ name: 'value', type: colDef.type, nullable: colDef.nullable },
      { name: 'frequency', type: 'BIGINT', nullable: false }];
    method = 'exact_frequency_table';
  } else {
    schema = [];
    if (dimension) schema.push({
      name: dimension, version: dimDef.version, type: colDef.type, nullable: colDef.nullable,
      ...(dimDef.bucket ? { bucket: dimDef.bucket, timezone: 'UTC' } : {}),
    });
    const aggregation = metricDef.aggregation;
    schema.push({
      name: goal.metric, version: metricDef.version, aggregation, unit: metricDef.unit,
      nullable: aggregation !== 'count',
      type: aggregation === 'count' ? 'BIGINT' : aggregation === 'sum' ? 'DECIMAL(38,2)' : 'DECIMAL',
      ...(aggregation === 'ratio_of_sums' ? { scale: 8, rounding: 'half_even' } : {}),
    });
    method = 'exact_aggregation';
  }
  return hash([publicPlan, source, schema, method, true, ...(path.length ? [path] : [])]);
}

function auditEvidence(session, entry, evidence, tally) {
  const { goal, expected, grant, allow_ratio_contributions } = entry;
  const { result } = session;
  const { manifest } = result;
  const anomaly = goal.goal === 'discover_anomaly';
  const quality = goal.goal === 'profile_quality';
  const operators = ['catalog_aggregate', ...(anomaly ? ['seasonal_mad', 'seasonal_theil_sen']
    : quality ? ['catalog_profile', 'total_variation']
      : [allow_ratio_contributions ? 'symmetric_ratio_change' : 'additive_difference'])];
  if (goal.drill_down) operators.push('ranked_drill_down');
  if (!id(session.session_id) || manifest?.manifest_id !== `${session.session_id}:manifest` ||
    !digest(manifest.plan_fingerprint) || !digest(manifest.result_fingerprint) || manifest.planner_version !== 9 ||
    !id(manifest.replay_unavailable) || manifest.replay_of !== undefined ||
    !exactFields(manifest, {}, ['manifest_id', 'source', 'metric', 'semantics', 'planner_version', 'operators',
      'plan_fingerprint', 'result_fingerprint', 'replay_unavailable']) ||
    !exactFields(manifest.source, { dataset: goal.dataset, version: definition.version, snapshot_id: grant.snapshot.id,
      observed_at: grant.snapshot.observed_at, complete: grant.snapshot.complete }, ['coverage']) ||
    !equal(manifest.metric, { metric: goal.metric, version: definition.metrics[goal.metric].version }) ||
    !equal(manifest.operators, operators.map(operator => ({ operator, version: 1 }))) ||
    !checkPlan(session, entry)) return 'MANIFEST';

  const pairs = expected.queries === 0 ? [] : anomaly || quality
    ? [goal.time_dimension, ...(expected.quality?.dimensions ?? []).map(item => item.dimension)]
    : [null, ...goal.allowed_dimensions.slice(0, expected.queries / 2 - 1)];
  if (evidence.length !== expected.queries || evidence.length !== pairs.length * 2) return 'EVIDENCE_COUNT';
  const evidenceByScope = new Map(pairs.map(dimension => [dimension, new Map()]));
  const ids = new Set();
  const fingerprints = new Set();
  for (const item of evidence) {
    const pair = evidenceByScope.get(item?.dimension);
    const operator = quality && item?.dimension !== goal.time_dimension ? 'catalog_profile' : 'catalog_aggregate';
    if (!pair || !exactFields(item, {}, ['kind', 'operator', 'operator_version', 'evidence_id', 'query_id',
      'manifest_ref', 'query_fingerprint', 'dimension', 'window']) ||
      (item.window !== 'baseline' && item.window !== 'assessment') || pair.has(item.window) ||
      item.kind !== 'metric' || item.operator !== operator || item.operator_version !== 1 ||
      !id(item.evidence_id) || item.query_id !== item.evidence_id || ids.has(item.evidence_id) ||
      item.manifest_ref !== manifest.manifest_id || !digest(item.query_fingerprint) ||
      fingerprints.has(item.query_fingerprint) ||
      item.query_fingerprint !== expectedQueryFingerprint(entry, item.dimension, item.window)) continue;
    pair.set(item.window, item.evidence_id);
    ids.add(item.evidence_id);
    fingerprints.add(item.query_fingerprint);
  }
  if (ids.size !== evidence.length) return 'EVIDENCE_SCOPE';

  const broken = new Set();
  const pairIds = scope => {
    const pair = evidenceByScope.get(scope);
    return [pair?.get('baseline'), pair?.get('assessment')];
  };
  function link(record, scopes) {
    const wanted = scopes.flatMap(pairIds);
    const actual = record?.evidence_ids;
    if (!Array.isArray(actual) || actual.length !== wanted.length) {
      for (const value of wanted) broken.add(value);
      return;
    }
    for (const [index, value] of wanted.entries()) {
      if (actual[index] !== value) broken.add(value);
    }
  }
  if (expected.series) link(result.series, [goal.time_dimension]);
  if (expected.quality) {
    link(result.quality, [goal.time_dimension]);
    for (const [index, row] of expected.quality.dimensions.entries()) {
      link(result.quality?.dimensions?.[index], [row.dimension]);
    }
  }
  function claimScopes(claim) {
    const groups = claim.group ?? { ...claim.parent_group, [claim.dimension]: null };
    return [null, ...goal.allowed_dimensions.filter(dimension => Object.hasOwn(groups, dimension))];
  }
  for (const [index, claim] of (expected.claims ?? []).entries()) link(result.claims?.[index], claimScopes(claim));
  for (const [index, remainder] of (expected.remainders ?? []).entries()) link(result.remainders?.[index], claimScopes(remainder));
  tally.verified = ids.size - [...broken].filter(value => ids.has(value)).length;
  return broken.size ? 'EVIDENCE_LINK' : null;
}

/** Grade a serialized session against independently frozen facts. */
export function gradeSession(entry, session) {
  const { expected, goal } = entry;
  const result = session?.result;
  const evidence = Array.isArray(result?.evidence) ? result.evidence : [];
  const tally = { published: evidence.length, verified: 0 };
  const detection = expected.series ? detectionCounts(expected.series, result?.series) : undefined;
  const grade = reason => ({ correct: reason === null, reason, evidence: tally, ...(detection && { detection }) });
  if (session?.status !== expected.status || session.error !== expected.error) return grade('STATUS');
  if (expected.status !== 'rejected') {
    if (session.budget_usage?.queries !== expected.queries) return grade('QUERY_COUNT');
    const depth = goal.goal === 'diagnose_change'
      ? (goal.drill_down ? Math.max(0, expected.queries / 2 - 1) : Number(expected.queries > 2))
      : Number(expected.queries > 0);
    if (session.budget_usage.depth !== depth) return grade('QUERY_DEPTH');
  }
  if (!expected.outcome) return grade(result === undefined ? null : 'UNEXPECTED_RESULT');
  if (result?.outcome !== expected.outcome) return grade('OUTCOME');
  if (!Array.isArray(result.evidence)) return grade('EVIDENCE_COUNT');
  const evidenceReason = auditEvidence(session, entry, evidence, tally);
  const reason = claimReason(result, entry);
  if (reason) return grade(reason);
  const warnings = expectedWarnings(expected);
  if (!Array.isArray(result.warnings) || !equal(new Set(result.warnings), warnings) ||
      result.warnings.length !== warnings.size) return grade('WARNINGS');
  const series = expected.series ? seriesReason(result.series, expected.series, entry.goal)
    : result.series === undefined ? null : 'UNEXPECTED_SERIES';
  const quality = expected.quality ? qualityReason(result.quality, expected.quality)
    : result.quality === undefined ? null : 'UNEXPECTED_QUALITY';
  const defect = series ?? quality ?? evidenceReason;
  if (defect) return grade(defect);
  if (!exactFields(result, {}, ['manifest', 'claims', 'claim_graph', 'warnings', 'evidence', 'outcome',
    ...(expected.remainders?.length ? ['remainders'] : []), ...(expected.quality ? ['quality'] : []),
    ...(expected.series ? ['series'] : [])])) return grade('UNEXPECTED_RESULT');
  const graph = verifyGraph(session);
  if (graph) tally.verified = 0;
  return grade(graph);
}
