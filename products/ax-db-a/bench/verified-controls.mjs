// Licensed under the Apache License, Version 2.0.

import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual as equal, parseArgs } from 'node:util';
import { registerDataset, startAnalysis } from '../index.mjs';
import { withLocalRead } from '../src/local.mjs';
import { isEntry } from './entry.mjs';

const require = createRequire(import.meta.url);
const version = 'akidb-a-energy-controls-v1';
const seed = 0xac9b40ef;
const dataset = 'meter_observations';
const needed = type => ({ type, nullable: false });
const definition = {
  dataset, version: 1, grain: ['workspace_id', 'id'], time_field: 'recorded_on',
  columns: { workspace_id: needed('VARCHAR'), id: needed('BIGINT'), recorded_on: needed('DATE'),
    scenario: needed('VARCHAR'), admitted: needed('BOOLEAN'), site: needed('VARCHAR'), meter: needed('VARCHAR'),
    energy: needed('DECIMAL(20,2)'), intervals: needed('BIGINT') },
  dimensions: { day: { column: 'recorded_on', version: 1, bucket: 'day' },
    site: { column: 'site', version: 1 }, meter: { column: 'meter', version: 1 } },
  metrics: { readings: { aggregation: 'count', version: 1, unit: 'readings' },
    energy: { aggregation: 'sum', column: 'energy', version: 1, unit: 'kWh' },
    rate: { aggregation: 'ratio_of_sums', numerator: 'energy', denominator: 'intervals', version: 1, unit: 'kWh/interval' } },
};
const policy = {
  workspace_id: 'grid-test', metrics: ['readings', 'energy', 'rate'], dimensions: ['day', 'site', 'meter'],
  budget: { max_rows: 200, max_bytes: 65_536, timeout_ms: 5_000 },
};
const cases = [];
const rows = [];
const day = index => new Date(Date.UTC(2030, 0, 1 + index)).toISOString().slice(0, 10);
const range = (start, n) => ({ start: day(start), end_exclusive: day(start + n) });

function scenario(id, goalFields, [baselineSize, assessmentSize], fill) {
  const offset = cases.length * 150;
  const baseline_period = range(offset, baselineSize);
  const period = range(offset + baselineSize, assessmentSize);
  const goal = { dataset, period, ...(baselineSize && { baseline_period }), ...goalFields };
  const dates = [Array.from({ length: baselineSize }, (_, index) => day(offset + index)),
    Array.from({ length: assessmentSize }, (_, index) => day(offset + baselineSize + index))];
  const add = (date, cents, units = 1, site = 'west', meter = 'x', workspace = policy.workspace_id, admitted = true) => {
    rows.push([workspace, rows.length + 1, date, id, admitted, site, meter, cents, units]);
  };
  const { expected, ...host } = fill(dates, add);
  for (const window of dates) {
    if (!window.length) continue;
    add(window[0], 9_900, 1, 'west', 'outside-workspace', 'GRID-TEST');
    add(window[0], 9_900, 1, 'west', 'outside-policy', policy.workspace_id, false);
  }
  cases.push({ id, goal, host, expected, snapshot: { id: `meter-control-${id}`, complete: true,
    observed_at: '2040-01-01T00:00:00Z', coverage: { start: day(offset), end_exclusive: period.end_exclusive } } });
}

// Independent oracle from exact means/sample variances and a composite
// Simpson integral of Student's density. Interval tolerance is 2e-9.
const comparisonGroups = [
  { name: 'west', n: 6, mean: 9.5 }, { name: 'east', n: 5, mean: 3.5 }, { name: 'north', n: 4, mean: 2.75 },
];
const comparisonContrasts = [
  { left: 'west', right: 'east', difference: 6, standard_error: 1.3784048752090223,
    degrees_of_freedom: 7.942794279427942, p_value: 0.002477736840717726, p_adjusted: 0.0074332105221531775,
    confidence_interval: [1.8355096035124765, 10.164490396487523], significant: true },
  { left: 'west', right: 'north', difference: 6.75, standard_error: 1.347837774610382,
    degrees_of_freedom: 7.336063886716338, p_value: 0.0013500240869914748, p_adjusted: 0.004050072260974424,
    confidence_interval: [2.5908381173540285, 10.909161882645972], significant: true },
  { left: 'east', right: 'north', difference: 0.75, standard_error: 0.9574271077563381,
    degrees_of_freedom: 6.980769230769232, p_value: 0.4591690026485402, p_adjusted: 1,
    confidence_interval: [-2.246835240559706, 3.746835240559706], significant: false },
];
const family = { metric: 'energy', group_dimension: 'site', unit_dimension: 'meter', groups: comparisonGroups.map(row => row.name) };

function comparisonCase(id, minimum_units, overlap = false) {
  scenario(id, { goal: 'compare_groups', ...family, budget: { max_queries: 1, max_depth: 2, top_k: 1 } }, [0, 7],
    ([, assessment], add) => {
      const samples = { west: [550, 750, 850, 1050, 1150, 1350], east: [150, 250, 350, 450, 550], north: [125, 225, 325, 425] };
      for (const [site, values] of Object.entries(samples)) {
        for (const [index, amount] of values.entries()) {
          const meter = overlap && site === 'east' && index === 0 ? 'west-0' : `${site}-${index}`;
          const date = assessment[index];
          if (index % 2) add(date, 18, 1, site, meter);
          add(date, amount - (index % 2 ? 18 : 0), 1, site, meter);
        }
      }
      const warning = overlap ? 'OVERLAPPING_UNITS' : minimum_units > 4 ? 'INSUFFICIENT_SAMPLE' : undefined;
      const comparison = { method: 'welch_t', alternative: 'two-sided', adjustment: 'bonferroni', family_size: 3,
        groups: comparisonGroups, contrasts: comparisonContrasts };
      const expected = { queries: 1, outcome: warning ? 'insufficient_data' : 'verified',
        ...(warning ? { warning } : { comparison }) };
      return { comparison_design: { ...family, design: 'independent', version: 1, minimum_units }, expected };
    });
}
comparisonCase('welch-independent', 4);
comparisonCase('welch-underpowered', 5);
comparisonCase('welch-overlap', 4, true);

function populationCase(id, counts, max_queries = 4) {
  scenario(id, { goal: 'diagnose_change', metric: 'energy', allowed_dimensions: [], budget: { max_queries } }, [3, 3],
    (dates, add) => {
      for (const [side, period] of dates.entries()) {
        for (const [index, date] of period.entries()) {
          for (let replicate = 0; replicate < counts[side][index]; replicate++) add(date, side ? 120 : 100);
        }
      }
      const population = counts.map(window => ({ buckets: 3, missing_buckets: window.filter(count => count === 0).length,
        low_buckets: window.filter(count => count === 1).length, row_count: String(window.reduce((a, b) => a + b)) }));
      const enough = counts.every(window => window.every(count => count >= 2));
      const expected = max_queries < 4 ? { queries: 0, error: 'LIMIT_EXCEEDED' }
        : { population, outcome: enough ? 'verified' : 'insufficient_data', queries: enough ? 4 : 2,
          ...(enough ? { delta: '1.40' } : { warning: 'INSUFFICIENT_POPULATION' }) };
      return { population_gate: { metric: 'readings', time_dimension: 'day', minimum_per_bucket: 2 }, expected };
    });
}
populationCase('population-pass', [[2, 3, 2], [3, 2, 2]]);
populationCase('population-gap-low', [[2, 2, 0], [2, 1, 2]]);
populationCase('population-budget', [[2, 3, 2], [3, 2, 2]], 3);

function ratioCase(id, reversed, top_k) {
  scenario(id, { goal: 'diagnose_change', metric: 'rate', allowed_dimensions: ['site'], budget: { max_queries: 4, top_k } },
    [4, 4], (dates, add) => {
      const baseline = [[100, 2], [140, 3], [260, 5]];
      const assessment = [[120, 3], [165, 2], [250, 6]];
      const sites = ['east', 'west', 'north'];
      for (const [side, values] of (reversed ? [assessment, baseline] : [baseline, assessment]).entries()) {
        for (const [index, [cents, units]] of values.entries()) add(dates[side][index], cents, units, sites[index]);
      }
      // Exact symmetric contributions by site are -123/4400, 39/550 and
      // -249/4400. Independent rounding misses the rounded total by one ulp.
      const signed = text => reversed ? (text.startsWith('-') ? text.slice(1) : `-${text}`) : text;
      const ranked = [['west', '0.07090909'], ['north', '-0.05659091'], ['east', '-0.02795454']];
      const expected = { queries: 4, outcome: 'verified', delta: signed('-0.01363636'),
        ranked: ranked.slice(0, top_k).map(([site, delta]) => [site, signed(delta)]),
        remainder: { omitted_groups: 3 - top_k, delta: signed(top_k === 1 ? '-0.08454545' : '-0.02795454') } };
      return { allow_ratio_contributions: true, expected };
    });
}
ratioCase('ratio-increasing-denominator', false, 1);
ratioCase('ratio-decreasing-denominator', true, 2);

let state = seed;
function uniform() {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  return (state >>> 0) / 2 ** 32;
}

function noisyCase(id, season_length, spikes, shifts, gaps = [], assessmentNoise = 70) {
  const baselineSize = season_length === 1 ? 54 : season_length * 12;
  scenario(id, { goal: 'discover_anomaly', metric: 'energy', time_dimension: 'day', season_length,
    budget: { top_k: 10 } }, [baselineSize, 48], (dates, add) => {
    const injections = new Map(spikes);
    for (const [start, length, effect] of shifts) {
      for (let slot = start; slot < start + length; slot++) injections.set(slot, effect);
    }
    for (const [side, window] of dates.entries()) {
      for (const [offset, date] of window.entries()) {
        const noise = Math.round((uniform() + uniform() - 1) * (side ? assessmentNoise : 70));
        if (side && gaps.includes(offset)) continue;
        const phase = ((side ? baselineSize : 0) + offset) % season_length;
        add(date, 5500 + 170 * phase + noise + (side ? injections.get(offset) ?? 0 : 0));
      }
    }
    // Each injection's label is assigned by design, including near-threshold
    // changes below the production detector's nominal sensitivity.
    const eligible = dates[1].filter((_, offset) => !gaps.includes(offset));
    const point_labels = [...injections].toSorted(([a], [b]) => a - b)
      .map(([offset, effect]) => ({ period: dates[1][offset], direction: effect > 0 ? 'up' : 'down' }));
    const change_labels = shifts.map(([offset, , effect]) => ({ start: dates[1][offset],
      confirmed_at: dates[1][offset + 2], direction: effect > 0 ? 'up' : 'down' }));
    return { expected: { queries: 2, outcome: gaps.length ? 'partial' : 'verified', season_length,
      baselineSize, assessmentSize: 48, missing: gaps.length, eligible, point_labels, change_labels } };
  });
}
noisyCase('noise-daily-null', 1, [], []);
noisyCase('noise-weekly-null', 7, [], [], [2, 27], 90);
noisyCase('noise-daily-spikes', 1, [[7, 69], [19, -81], [31, 94]], [], [2, 35]);
noisyCase('noise-weekly-shifts', 7, [[5, 79]], [[11, 5, -82], [29, 4, 91]], [2, 27]);
noisyCase('noise-weekly-mixed', 7, [[9, 95], [26, -88]], [[16, 4, 68]]);

function freeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export const controls = freeze({ version, seed, definition, policy, cases, rows,
  comparison_absolute_tolerance: 2e-9, change_confirmation_slots: 3 });
export const controlsSha256 = createHash('sha256').update(JSON.stringify(controls)).digest('hex');
const frozenSha256 = '05a0d19bc2d72f3b88f82066e86bc5e09bdcc1ba00fad6c56e3efa5ccee38417';
export const detectionGoals = Object.freeze({ minimum_precision: 0.85, minimum_recall: 0.80 });

export function checkControlsFixture() {
  if (controlsSha256 !== frozenSha256) throw new Error('The meter control specification has changed');
}

function literal(value) {
  if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`;
  return String(value);
}

function seedSql() {
  const values = rows.map(([workspace, id, date, scenario, admitted, site, meter, cents, units]) =>
    `(${[workspace, id, date, scenario, admitted, site, meter, units, cents].map(literal).join(',')})`);
  return `CREATE TABLE ${dataset} AS
    SELECT workspace_id COLLATE NOCASE AS workspace_id, id::BIGINT AS id, recorded_on::DATE AS recorded_on,
      scenario, admitted, site, meter, (cents * 0.01)::DECIMAL(20,2) AS energy, intervals::BIGINT AS intervals
    FROM (VALUES ${values.join(',\n')}) v(workspace_id, id, recorded_on, scenario, admitted, site, meter, intervals, cents);`;
}

function fieldsMatch(actual, expected) {
  return actual != null && Object.entries(expected).every(([key, value]) => equal(actual[key], value));
}

function evidenceMatch(result, ids, scopes) {
  if (!Array.isArray(ids) || ids.length !== scopes.length || new Set(ids).size !== ids.length) return false;
  const index = new Map(result.evidence.map(entry => [entry.evidence_id, entry]));
  return scopes.every(([operator, window, dimension], offset) => {
    const entry = index.get(ids[offset]);
    return fieldsMatch(entry, { kind: 'metric', operator, operator_version: 1, window, dimension,
      manifest_ref: result.manifest.manifest_id }) && /^[a-f0-9]{64}$/.test(entry.query_fingerprint);
  });
}

const scopes = (operator, dimension) => ['baseline', 'assessment'].map(window => [operator, window, dimension]);
const exact = value => BigInt(value.replace('.', ''));

function comparisonMatches(actual, expected) {
  const { contrasts, groups, ...method } = expected;
  if (!fieldsMatch(actual, { ...method, causal_claim: false }) || actual.groups?.length !== groups.length ||
    !groups.every((group, index) => fieldsMatch(actual.groups[index], group)) || actual.contrasts?.length !== contrasts.length) return false;
  const tolerant = (a, b) => Number.isFinite(a) && Math.abs(a - b) <= controls.comparison_absolute_tolerance;
  return contrasts.every((contrast, index) => {
    const { left, right, significant, confidence_interval, ...numbers } = contrast;
    const observed = actual.contrasts[index];
    return fieldsMatch(observed, { left, right, significant }) &&
      Object.entries(numbers).every(([key, value]) => tolerant(observed[key], value)) &&
      confidence_interval.every((value, side) => tolerant(observed.confidence_interval?.[side], value));
  });
}

function scoreDetection(series, expected) {
  const expectedPoints = new Map(expected.point_labels.map(point => [point.period, point.direction]));
  const actualPoints = new Map((series?.anomalies ?? []).map(point => [point.period, point.direction]));
  const points = { tp: 0, fp: 0, fn: 0, tn: 0, missed: [], false_alerts: [], wrong_direction: [] };
  for (const period of expected.eligible) {
    if (expectedPoints.has(period)) {
      if (actualPoints.has(period)) {
        points.tp++;
        if (expectedPoints.get(period) !== actualPoints.get(period)) points.wrong_direction.push(period);
      } else {
        points.fn++;
        points.missed.push(period);
      }
    } else if (actualPoints.has(period)) {
      points.fp++;
      points.false_alerts.push(period);
    } else points.tn++;
  }
  const reportedChanges = (series?.changes ?? []).map(({ start, confirmed_at, direction }) => ({ start, confirmed_at, direction }));
  const changes = {
    matched: expected.change_labels.filter(label => reportedChanges.some(change => equal(label, change))).length,
    missed: expected.change_labels.filter(label => !reportedChanges.some(change => equal(label, change))),
    false_alerts: reportedChanges.filter(change => !expected.change_labels.some(label => equal(label, change))),
  };
  changes.overlap_diagnostics = changes.missed.flatMap(label => changes.false_alerts
    .filter(change => label.direction === change.direction && label.start <= change.confirmed_at && change.start <= label.confirmed_at)
    .map(change => ({ label, reported: change, start_delay_days: (Date.parse(change.start) - Date.parse(label.start)) / 86_400_000 })));
  return { points, changes };
}

function grade(entry, session, reads) {
  const { expected, goal, snapshot } = entry;
  const { result } = session;
  const failures = [];
  const require = (condition, reason) => { if (!condition) failures.push(reason); };
  require(reads === expected.queries, 'OWNER_READS');
  if (expected.error) {
    require(session.status === 'rejected' && session.error === expected.error && result === undefined, 'REFUSAL');
  } else {
    require(result?.outcome === expected.outcome && session.status === (expected.outcome === 'partial' ? 'partial' : 'completed'),
      'OUTCOME');
    require(session.budget_usage?.queries === expected.queries, 'QUERY_COUNT');
    require(fieldsMatch(result?.manifest?.source, { dataset, snapshot_id: snapshot.id, observed_at: snapshot.observed_at }) &&
      fieldsMatch(result?.manifest?.metric, { metric: goal.metric, version: 1 }), 'MANIFEST');
    require(result?.evidence.length === expected.queries &&
      new Set(result.evidence.map(item => item.evidence_id)).size === expected.queries, 'EVIDENCE_COUNT');
  }
  if (expected.warning) {
    require(result?.warnings.includes(expected.warning), 'WARNING');
    require(result?.claims.length === 0 && !result.comparison && !result.series, 'SUPPRESSION');
  }
  if (expected.comparison) {
    require(comparisonMatches(result?.comparison, expected.comparison), 'WELCH');
  }
  if (goal.goal === 'compare_groups' && result) {
    const ids = result.comparison?.evidence_ids ?? result.evidence.map(item => item.evidence_id);
    require(evidenceMatch(result, ids, [['catalog_aggregate', 'assessment', 'site']]), 'COMPARISON_EVIDENCE');
  }
  if (expected.population) {
    const [baseline, assessment] = expected.population;
    require(fieldsMatch(result?.population, { baseline, assessment }), 'POPULATION');
    if (result?.population) require(evidenceMatch(result, result.population.evidence_ids, scopes('catalog_population', 'day')),
      'POPULATION_EVIDENCE');
  }
  if (expected.delta) {
    require(result?.claims?.[0]?.delta === expected.delta && result.claims[0].total_delta === expected.delta, 'TOTAL');
    if (result?.claims?.length) require(evidenceMatch(result, result.claims[0].evidence_ids,
      scopes('catalog_aggregate', null)), 'TOTAL_EVIDENCE');
  }
  if (expected.ranked && result) {
    const { claims, remainders = [] } = result;
    const ranked = claims.slice(1).map(claim => [claim.group.site, claim.delta]);
    require(equal(expected.ranked, ranked) && remainders.length === 1 &&
      fieldsMatch(remainders[0], { ...expected.remainder, dimension: 'site', total_delta: expected.delta }), 'ROUNDED_BALANCE');
    require([...claims.slice(1), ...remainders].every(claim => evidenceMatch(result, claim.evidence_ids,
      [...scopes('catalog_aggregate', null), ...scopes('catalog_aggregate', 'site')])), 'RATIO_EVIDENCE');
    if (claims.length) require([...claims.slice(1), ...remainders].reduce((total, item) => total + exact(item.delta), 0n) ===
      exact(claims[0].delta), 'EXACT_RECONCILIATION');
  }

  let detection;
  if (expected.eligible) {
    const series = result?.series;
    require(fieldsMatch(series, { season_length: expected.season_length, baseline_buckets: expected.baselineSize,
      baseline_missing: 0, assessment_buckets: expected.assessmentSize, assessment_missing: expected.missing,
      assessed: expected.eligible.length }), 'SERIES_COVERAGE');
    if (series) {
      require(evidenceMatch(result, series.evidence_ids, scopes('catalog_aggregate', 'day')), 'SERIES_EVIDENCE');
      require(fieldsMatch(series.method, { name: 'seasonal_mad', version: 1, threshold: 3.5, shift_threshold: 2,
        change_window: 3, minimum_samples: 5, minimum_deviation: 0 }), 'SERIES_METHOD');
      require(!result.warnings.includes('TOP_K_TRUNCATED') && series.anomalies.every(item => expected.eligible.includes(item.period)),
        'SERIES_ALERT_COVERAGE');
    }
    detection = scoreDetection(series, expected);
  }
  return { id: entry.id, goal: goal.goal, status: session.status, outcome: result?.outcome ?? null, error: session.error ?? null,
    owner_reads: reads, expected_owner_reads: expected.queries, structurally_correct: failures.length === 0, failures,
    warnings: result?.warnings ?? [],
    ...(result?.comparison && { comparison: { groups: result.comparison.groups, contrasts: result.comparison.contrasts } }),
    ...(result?.population && { population: { baseline: result.population.baseline, assessment: result.population.assessment } }),
    ...(expected.ranked && result && { ratio: { total: result.claims[0]?.delta,
      ranked: result.claims.slice(1).map(claim => [claim.group.site, claim.delta]), remainder: result.remainders?.[0]?.delta } }),
    ...(detection && { detection }) };
}

function detectionReport(evaluated) {
  const scores = evaluated.flatMap(({ detection }) => detection ? [detection] : []);
  const sum = (items, key) => items.reduce((total, item) => total + item[key], 0);
  const points = scores.map(score => score.points);
  const tp = sum(points, 'tp'), fp = sum(points, 'fp'), fn = sum(points, 'fn'), tn = sum(points, 'tn');
  return { points: { tp, fp, fn, tn, precision: tp + fp ? tp / (tp + fp) : null, recall: tp + fn ? tp / (tp + fn) : null,
    fpr: fp + tn ? fp / (fp + tn) : null }, changes: {
    matched: sum(scores.map(score => score.changes), 'matched'),
    missed: scores.reduce((total, score) => total + score.changes.missed.length, 0),
    false_alerts: scores.reduce((total, score) => total + score.changes.false_alerts.length, 0),
    overlaps: scores.reduce((total, score) => total + score.changes.overlap_diagnostics.length, 0),
  } };
}

export async function runVerifiedControls() {
  checkControlsFixture();
  const api = require('@duckdb/node-api');
  const model = registerDataset(definition);
  const directory = await mkdtemp(join(tmpdir(), 'akidb-a-energy-controls-'));
  try {
    const path = join(await realpath(directory), 'meters.duckdb');
    const database = await api.DuckDBInstance.create(path, { threads: '1', enable_external_access: 'false' });
    try {
      const connection = await database.connect();
      try { (await connection.run(seedSql())).closeSync(); }
      finally { connection.closeSync(); }
    } finally {
      database.closeSync();
    }
    const evaluated = await withLocalRead({ api }, path, async read => {
      const evaluated = [];
      for (const entry of cases) {
        let reads = 0;
        const host = { ...entry.host, authorize: () => ({ ...policy, dataset: model, snapshot: entry.snapshot,
          constraints: [{ column: 'scenario', op: 'eq', value: entry.id }, { column: 'admitted', op: 'eq', value: 'true' }],
          read(...args) { reads++; return read(...args); } }) };
        let session;
        try { session = await (await startAnalysis(model, entry.goal, host)).result; }
        catch (error) { session = { status: 'rejected', error: error.code }; }
        evaluated.push(grade(entry, session, reads));
      }
      return evaluated;
    });
    const detection = detectionReport(evaluated);
    const { precision, recall } = detection.points;
    const goals = detectionGoals;
    return { format: 'akidb-a-energy-controls-report-v1', fixture: { version, seed, sha256: controlsSha256 },
      engine: { node: process.version, duckdb: api.version() }, evaluated: evaluated.length,
      structurally_correct: evaluated.filter(item => item.structurally_correct).length,
      measurement: {
        points: 'Each injected slot is positive. All other observed assessment slots are negative. Direction mismatches are separate.',
        changes: 'Exact start, confirmation and direction determine the counts. Overlap diagnostics show delayed or early reports without changing the exact counts.',
        scope: 'One local SDK run per synthetic case. Structural checks and detection accuracy are reported independently.',
      },
      detection, goals, detection_goals_met: precision >= goals.minimum_precision && recall >= goals.minimum_recall,
      cases: evaluated };
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (isEntry(import.meta)) {
  const { values } = parseArgs({ options: { 'require-detection': { type: 'boolean' } } });
  const report = await runVerifiedControls();
  console.log(JSON.stringify(report, null, 2));
  if (report.structurally_correct !== report.evaluated ||
      (values['require-detection'] && !report.detection_goals_met)) process.exitCode = 1;
}
