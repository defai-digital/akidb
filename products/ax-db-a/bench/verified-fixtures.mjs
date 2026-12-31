// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const fixtureVersion = 'akidb-a-verified-holdout-v1';
export const seed = 0x51a7c0de;
const dataset = 'validation_sales';
const cuts = ['region', 'channel', 'product'];
const field = (type, nullable = false) => ({ type, nullable });
export const definition = {
  dataset, version: 1, grain: ['workspace_id', 'id'], time_field: 'sold_on',
  columns: {
    workspace_id: field('VARCHAR'), id: field('BIGINT'), sold_on: field('DATE'), scenario: field('VARCHAR'),
    included: field('BOOLEAN'), region: field('VARCHAR', true), channel: field('VARCHAR'), product: field('VARCHAR'),
    amount: field('DECIMAL(24,2)'), units: field('BIGINT'),
  },
  dimensions: { day: { column: 'sold_on', bucket: 'day', version: 1 },
    ...Object.fromEntries(cuts.map(column => [column, { column, version: 1 }])) },
  metrics: {
    orders: { aggregation: 'count', unit: 'orders', version: 1 },
    revenue: { aggregation: 'sum', column: 'amount', unit: 'USD', version: 1 },
    unit_price: { aggregation: 'ratio_of_sums', numerator: 'amount', denominator: 'units', unit: 'USD/unit', version: 1 },
    distinct_skus: { aggregation: 'count_distinct', column: 'product', unit: 'SKUs', version: 1 },
  },
};
export const policy = {
  workspace_id: 'evaluation', metrics: Object.keys(definition.metrics), dimensions: Object.keys(definition.dimensions),
  profiles: cuts, budget: { max_rows: 128, max_bytes: 65_536, timeout_ms: 5_000 },
};

export const cases = [];
const tuples = [];
let state = seed;
const random = n => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) % n;
const sum = values => values.reduce((a, b) => a + b, 0n);
const abs = value => value < 0n ? -value : value;
const asDate = day => new Date(Date.UTC(2020, 0, day + 1)).toISOString().slice(0, 10);
const span = (day, length) => ({ start: asDate(day), end_exclusive: asDate(day + length) });

export function decimal(value, digits) {
  if (!digits) return String(value);
  const raw = String(abs(value)).padStart(digits + 1, '0');
  return `${value < 0n ? '-' : ''}${raw.slice(0, -digits)}.${raw.slice(-digits)}`;
}

function scenario(id, stratum, fields, lengths, assess, { negative = false, amend = {} } = {}) {
  const day = cases.length * 120;
  const [beforeLength, afterLength] = lengths;
  const goal = { dataset, baseline_period: span(day, beforeLength), period: span(day + beforeLength, afterLength), ...fields };
  const dates = [Array.from({ length: beforeLength }, (_, i) => asDate(day + i)),
    Array.from({ length: afterLength }, (_, i) => asDate(day + beforeLength + i))];
  const grant = {
    snapshot: { id: `verified-v1-${id}`, observed_at: '2070-01-01T00:00:00Z', complete: true,
      coverage: { start: goal.baseline_period.start, end_exclusive: goal.period.end_exclusive } },
    constraints: [{ column: 'scenario', op: 'eq', value: id }, { column: 'included', op: 'eq', value: 'true' }],
  };
  const { rows, expected } = assess(dates);
  Object.assign(grant, typeof amend === 'function' ? amend(grant) : amend);
  // Both sentinels would dramatically alter the result if a scope filter disappeared.
  const excluded = { day: dates[1][0], region: 'Excluded', channel: 'Excluded', product: 'Excluded', amount: 900_000_000n, units: 1n };
  for (const row of [...rows, { ...excluded, foreign: true }, { ...excluded, included: false }]) {
    const key = row.duplicate ? tuples.length : tuples.length + 1;
    tuples.push([row.foreign ? 'EVALUATION' : policy.workspace_id, key, row.day, id, row.included ?? true,
      row.region, row.channel, row.product, decimal(row.amount, 2), String(row.units)]);
  }
  cases.push({ id, stratum, cohort: negative ? 'negative' : 'answerable', goal, grant,
    allow_ratio_contributions: fields.metric === 'unit_price' && id !== 'ratio-forbidden', expected });
}

function row(day, [region, channel, product], amount, units = 1n) {
  return { day, region, channel, product, amount, units };
}

function diagnosisRows(dates, index, ratio) {
  const leader = [null, 'North', 'Other'][index % 3];
  const keys = [[leader, 'Web', 'New'], [leader, 'Web', 'Core'], [leader, 'Store', 'Core'],
    ['South', 'Web', 'Core'], ['West', 'Store', 'Legacy']];
  if (ratio) {
    const before = keys.map(() => 60n + BigInt(random(101)));
    const changes = [240, -42, -29, 13, -52];
    const mix = [10n, -7n, 1n, 3n, -7n];
    const weight = index % 3 === 0 ? 1n : 2n;
    return keys.flatMap((key, i) => [row(dates[0][i], key, before[i], 20n),
      row(dates[1][i], key, before[i] * weight + BigInt(changes[i] + random(13) - 6), 20n * weight + mix[i])]);
  }
  const occurrences = [[4, 19], [5, 3], [3, 2], [0, 4], [3, 0]];
  const side = index % 2;
  return keys.flatMap((key, i) => {
    const amount = BigInt(110 + random(113)) * (i === 1 && index % 3 === 0 ? -1n : 1n);
    return dates.flatMap((days, period) => Array.from({ length: occurrences[i][period ^ side] + (i < 3 ? index % 3 : 0) },
      (_, j) => row(days[(i + 2 * j) % days.length], key, amount + BigInt(random(19)))));
  });
}

/** Exact oracle derived from authorized facts, using the two ratio update orders. */
export function diagnosis(rows, dates, metric, dimensions, { top_k = 10, max_queries = 40, max_depth = 3 } = {}, nested = false) {
  const ratio = metric === 'unit_price';
  const count = metric === 'orders';
  const take = records => count ? BigInt(records.length) : sum(records.map(record => record.amount));
  const units = records => sum(records.map(record => record.units));
  const split = records => [records.filter(record => record.day < dates[1][0]), records.filter(record => record.day >= dates[1][0])];
  const [before, after] = split(rows);
  const [n0, n1] = [take(before), take(after)];
  const [d0, d1] = [units(before), units(after)];
  // Empty totals and undefined ratios have dedicated negative controls.
  // Branch contributions always use the two full-window denominators.
  assert(before.length && after.length);
  if (ratio) assert(d0 > 0n && d1 > 0n);
  const digits = ratio ? 8 : count ? 0 : 2;
  function change(records) {
    const [left, right] = split(records);
    const diff = take(right) - take(left);
    if (!ratio) return diff;
    const weight = units(right) - units(left);
    const beforeRatePath = diff * d1 - weight * n1;
    const afterRatePath = diff * d0 - weight * n0;
    const scaled = (beforeRatePath + afterRatePath) * 100_000_000n;
    const divisor = 200n * d0 * d1;
    assert.equal(scaled % divisor, 0n, 'ratio fixture contributions must be exactly displayable');
    return scaled / divisor;
  }
  const total = change(rows);
  function claim(scope, value, denominator, parent) {
    return { ...scope, delta: decimal(value, digits), total_delta: decimal(denominator, digits),
      contribution_share: denominator ? Number(value) / Number(denominator) || 0 : null,
      ...(parent && { parent_group: parent }) };
  }
  const claims = [claim({ group: {} }, total, total)];
  const remainders = [];
  const warnings = new Set(total ? [] : ['ZERO_TOTAL_CHANGE']);
  let parent;
  let addressed = 0;
  let partial = false;
  for (const dimension of dimensions) {
    if ((nested && addressed >= max_depth) || (addressed + 2) * 2 > max_queries) {
      warnings.add(nested && addressed >= max_depth ? 'DEPTH_LIMIT' : 'QUERY_BUDGET_LIMIT');
      partial = true;
      break;
    }
    const relevant = parent ? rows.filter(record => Object.entries(parent).every(([key, value]) => record[key] === value)) : rows;
    // A nested detail query can return no groups on one side, even
    // when both overall windows are populated. Propagate that warning
    // only for a branch that was actually queried.
    if (split(relevant).some(window => !window.length)) warnings.add('EMPTY_POPULATION');
    const buckets = Map.groupBy(relevant, record => record[dimension]);
    const ranked = [...buckets].map(([key, records]) => ({ key, value: change(records) })).sort((a, b) => {
      if (abs(a.value) !== abs(b.value)) return abs(a.value) > abs(b.value) ? -1 : 1;
      if (a.key === null || b.key === null) return a.key === null ? 1 : -1;
      return a.key < b.key ? -1 : 1;
    });
    const denominator = change(relevant);
    assert.equal(sum(ranked.map(entry => entry.value)), denominator);
    for (const { key, value } of ranked.slice(0, top_k)) {
      claims.push(claim({ group: { ...parent, [dimension]: key } }, value, denominator, parent));
    }
    const omitted = ranked.slice(top_k);
    if (omitted.length) {
      remainders.push(claim({ dimension, omitted_groups: omitted.length }, sum(omitted.map(entry => entry.value)), denominator, parent));
      warnings.add('TOP_K_TRUNCATED');
    }
    addressed++;
    if (nested) {
      if (!ranked[0]?.value && addressed < dimensions.length) {
        warnings.add('NO_DISPLAYED_CONTRIBUTION');
        break;
      }
      parent = { ...parent, [dimension]: ranked[0].key };
    }
  }
  if (!nested && addressed > 1) warnings.add('INDEPENDENT_DIMENSION_BREAKDOWNS');
  return { status: partial ? 'partial' : 'completed', outcome: partial ? 'partial' : 'verified',
    queries: 2 + 2 * addressed, warnings: [...warnings], claims, remainders };
}

function diagnosisCase(id, index, metric, dimensions, budget, nested, negative = false) {
  scenario(id, `${nested ? 'nested' : 'independent'}/${metric}`, {
    goal: 'diagnose_change', metric, allowed_dimensions: dimensions, ...(budget && { budget }), ...(nested && { drill_down: true }),
  }, [7, 7], dates => {
    const rows = diagnosisRows(dates, index, metric === 'unit_price');
    return { rows, expected: diagnosis(rows, dates, metric, dimensions, budget, nested) };
  }, { negative });
}

for (const [metric, size] of [['orders', 13], ['revenue', 14], ['unit_price', 20]]) {
  for (let i = 0; i < size; i++) {
    const nested = i % 3 === 0 || i % 5 === 0;
    diagnosisCase(`${metric}-${i + 1}`, i, metric, cuts.slice(0, nested ? 3 : i % 2 + 1), { top_k: i % 2 + 1 }, nested);
  }
}

function center(values) {
  const ordered = values.toSorted((a, b) => a - b);
  return (ordered[(ordered.length - 1) >> 1] + ordered[ordered.length >> 1]) / 2;
}

function seriesCase(kind, index) {
  const phases = index % 2 ? 7 : 1;
  const gap = index % 3 === 0;
  const severity = kind === 'normal' || kind === 'trend' ? 'none' : index % 4 < 2 ? 'moderate' : 'strong';
  const levels = Array.from({ length: phases }, (_, i) => 30 + 13 * i + random(7));
  const before = Array.from({ length: phases * 7 }, (_, i) => levels[i % phases] + [0, 1, -1, 2, -2, 0, 0][Math.floor(i / phases)]);
  const trend = kind === 'trend';
  const after = Array.from({ length: 6 * Math.max(phases, 4) }, (_, i) => levels[i % phases]);
  const alerts = new Map();
  const shiftStart = 8 + random(5);
  const amplitude = severity === 'strong' ? 14 + random(8) : 6 + random(3);
  const sign = index % 4 < 2 ? 1 : -1;
  if (kind === 'spike') {
    alerts.set(shiftStart, sign * amplitude);
    alerts.set(after.length - 6, -sign * (amplitude + 1));
  }
  if (kind === 'change') for (let i = shiftStart; i < shiftStart + 4; i++) alerts.set(i, sign * amplitude);
  for (const [i, shift] of alerts) after[i] += shift;
  if (gap) after[3] = null;
  if (trend) for (let i = 0; i < after.length; i++) if (after[i] !== null) after[i] = after[i] * 100 + sign * i;

  scenario(`${kind}-${index + 1}`, `day/${phases}/${severity}/${kind}`, {
    goal: 'discover_anomaly', metric: 'revenue', time_dimension: 'day', season_length: phases,
  }, [before.length, after.length], dates => {
    // The trend drifts by one cent per bucket. It remains below both alert thresholds.
    const values = trend ? before.map(value => value * 100) : before;
    const point = (value, day) => ({ period: day, observed: decimal(BigInt(value) * (trend ? 1n : 100n), 2) });
    const phaseObservations = levels.map((_, phase) => after.filter((value, i) => value !== null && i % phases === phase).length);
    const references = levels.map((_, phase) => {
      const sample = before.filter((_, i) => i % phases === phase);
      const median = center(sample);
      return { phase_samples: sample.length, baseline_median: median, baseline_mad: center(sample.map(n => Math.abs(n - median))) };
    });
    const eligible = after.flatMap((value, i) => {
      if (value === null) return [];
      const reference = references[i % phases];
      const usd = trend ? value / 100 : value;
      const score = 0.6744897501960817 * (usd - reference.baseline_median) / reference.baseline_mad;
      return [{ ...point(value, dates[1][i]), ...reference, score_min: score - 1e-12, score_max: score + 1e-12 }];
    });
    const slopes = [];
    for (let i = 0; i < after.length; i++) {
      if (after[i] === null) continue;
      for (let j = i + phases; j < after.length; j += phases) {
        if (after[j] !== null) slopes.push((after[j] - after[i]) / ((trend ? 100 : 1) * (j - i)));
      }
    }
    const slope = center(slopes);
    const series = { time_dimension: 'day', bucket: 'day', season_length: phases,
      baseline_buckets: before.length, baseline_missing: 0, assessment_buckets: after.length,
      assessment_missing: gap ? 1 : 0, assessed: eligible.length, eligible,
      denominators: { observed: eligible.length, positive: alerts.size, negative: eligible.length - alerts.size },
      anomalies: [...alerts].map(([i, movement]) => ({ ...point(after[i], dates[1][i]), direction: movement > 0 ? 'up' : 'down' })),
      changes: kind === 'change' ? [{ start: dates[1][shiftStart], confirmed_at: dates[1][shiftStart + 2], direction: sign > 0 ? 'up' : 'down' }] : [],
      trend: { direction: slope > 0 ? 'up' : slope < 0 ? 'down' : 'flat', first_period: eligible[0].period,
        last_period: eligible.at(-1).period, observations: eligible.length, pairs: slopes.length, phases,
        phase_observations: phaseObservations, slope_min: slope - 1e-12, slope_max: slope + 1e-12 },
    };
    const rows = [values, after].flatMap((period, side) => period.flatMap((value, i) => value === null ? [] : [
      row(dates[side][i], ['North', 'Web', 'Core'], BigInt(value) * (trend ? 1n : 100n)),
    ]));
    return { rows, expected: { status: gap ? 'partial' : 'completed', outcome: gap ? 'partial' : 'verified', queries: 2,
      warnings: [...(gap ? ['MISSING_OBSERVATIONS'] : []), ...(kind === 'normal' && slope === 0 ? ['NO_FINDINGS'] : [])], series } };
  });
}

for (const [kind, count] of [['normal', 12], ['spike', 12], ['change', 12], ['trend', 8]]) {
  for (let i = 0; i < count; i++) seriesCase(kind, i);
}

function gcd(a, b) {
  while (b) [a, b] = [b, a % b];
  return a;
}

// Sort slopes as rational numbers so the reference keeps exact calendar
// distances and makes just one conversion to a floating-point estimate.
export function trendReference(cents, dates, phases) {
  const groups = Array.from({ length: phases }, () => []);
  const slopes = [];
  for (let i = 0; i < cents.length; i++) {
    if (cents[i] === null) continue;
    const group = groups[i % phases];
    for (const j of group) slopes.push([BigInt(cents[i] - cents[j]), 100n * BigInt(i - j)]);
    group.push(i);
  }
  const counts = groups.map(group => group.length);
  if (counts.some(count => count < 5)) throw new Error('Underpopulated trend fixture');
  slopes.sort(([a, b], [c, d]) => a * d < c * b ? -1 : a * d > c * b ? 1 : 0);
  const [a, b] = slopes[Math.floor((slopes.length - 1) / 2)];
  const [c, d] = slopes[Math.floor(slopes.length / 2)];
  const numerator = a * d + c * b;
  const slope = Number(numerator) / Number(2n * b * d);
  const observed = dates.filter((_, i) => cents[i] !== null);
  return { direction: numerator > 0n ? 'up' : numerator < 0n ? 'down' : 'flat',
    first_period: observed[0], last_period: observed.at(-1), observations: observed.length, pairs: slopes.length,
    phases, phase_observations: counts, slope_min: slope - 1e-12, slope_max: slope + 1e-12 };
}

export function qualityReference(byPeriod, dates, allowed, { empty = false, capped = false } = {}) {
  const [base, end] = byPeriod.map(period => BigInt(period.length));
  const population = (period, i) => ({ row_count: String(period.length), buckets: dates[i].length,
    missing_buckets: dates[i].length - new Set(period.map(item => item.day)).size });
  const dimensions = (empty ? [] : allowed.slice(0, capped ? 1 : allowed.length)).map(dimension => {
    const [a, b] = byPeriod.map(period => Map.groupBy(period, record => record[dimension]));
    const product = base * end;
    let overlap = 0n;
    for (const [key, left] of a) {
      const w0 = BigInt(left.length) * end;
      const w1 = BigInt(b.get(key)?.length ?? 0) * base;
      overlap += w0 < w1 ? w0 : w1;
    }
    const divisor = gcd(product - overlap, product);
    const summarize = (frequencies, count) => ({ row_count: String(count), missing: String(frequencies.get(null)?.length ?? 0),
      distinct: String(frequencies.size - Number(frequencies.has(null))) });
    return { dimension, baseline: summarize(a, base), assessment: summarize(b, end), distribution_shift: {
      method: 'total_variation', numerator: String((product - overlap) / divisor), denominator: String(product / divisor),
    } };
  });
  const baseline = population(byPeriod[0], 0);
  const assessment = population(byPeriod[1], 1);
  return { status: capped ? 'partial' : 'completed',
    outcome: empty ? 'insufficient_data' : capped ? 'partial' : 'verified', queries: 2 + 2 * dimensions.length,
    warnings: [...(baseline.missing_buckets || assessment.missing_buckets ? ['MISSING_BUCKETS'] : []),
      ...(empty ? ['EMPTY_ASSESSMENT'] : []), ...(capped ? ['QUERY_BUDGET_LIMIT'] : [])],
    quality: { time_dimension: 'day', bucket: 'day', baseline, assessment, dimensions } };
}

function qualityCase(index, { empty = false, capped = false } = {}) {
  const goal = { goal: 'profile_quality', metric: 'orders', time_dimension: 'day', allowed_dimensions: cuts.slice(0, 2),
    ...(capped && { budget: { max_queries: 4 } }) };
  const id = empty ? 'quality-empty' : capped ? 'quality-capped' : `quality-${index + 1}`;
  scenario(id, 'quality/day/frequency-overlap', goal, [7, 8], dates => {
    const byPeriod = dates.map((period, side) => period.flatMap((day, i) => {
      if ((side === 1 && empty) || (i + side + index) % 5 === 0) return [];
      return Array.from({ length: 1 + random(4) }, (_, j) => row(day,
        [[null, 'North', 'South', 'Other'][(random(13) + side * (index % 3)) % 4], (i + j + side) % 2 ? 'Web' : 'Store', 'Core'],
        100n + BigInt(random(500))));
    }));
    const expected = qualityReference(byPeriod, dates, goal.allowed_dimensions, { empty, capped });
    return { rows: byPeriod.flat(), expected };
  }, { negative: empty || capped });
}

for (let i = 0; i < 17; i++) qualityCase(i);
qualityCase(17, { empty: true });
qualityCase(18, { capped: true });
diagnosisCase('diagnosis-capped', 4, 'orders', cuts, { max_queries: 3 }, false, true);
diagnosisCase('diagnosis-depth', 5, 'unit_price', cuts, { top_k: 1, max_depth: 1 }, true, true);

const insufficient = (warning, queries = 0) => ({ status: 'completed', outcome: 'insufficient_data', queries, warnings: [warning] });
const fail = (status, error, queries = 0) => ({ status, error, queries });
function negativeDiagnosis(id, expected, { amend, metric = 'revenue', transform = rows => rows } = {}) {
  scenario(id, `negative/${id}`, { goal: 'diagnose_change', metric, allowed_dimensions: ['region'] }, [7, 7], dates => ({
    rows: transform(diagnosisRows(dates, 6, metric === 'unit_price')), expected,
  }), { negative: true, amend });
}
negativeDiagnosis('coverage-unknown', insufficient('COVERAGE_UNKNOWN'), { amend: ({ snapshot }) => {
  const { coverage, ...uncovered } = snapshot;
  return { snapshot: uncovered };
} });
negativeDiagnosis('coverage-outside', insufficient('OUTSIDE_COVERAGE'), { amend: ({ snapshot }) => ({
  snapshot: { ...snapshot, coverage: { ...snapshot.coverage,
    start: new Date(Date.parse(snapshot.coverage.start) + 86_400_000).toISOString().slice(0, 10) } },
}) });
negativeDiagnosis('snapshot-early', insufficient('SNAPSHOT_BEFORE_ASSESSMENT_END'), { amend: ({ snapshot }) => ({
  snapshot: { ...snapshot, observed_at: `${snapshot.coverage.start}T00:00:00Z` },
}) });
negativeDiagnosis('ratio-forbidden', insufficient('RATIO_CONTRIBUTIONS_NOT_AUTHORIZED'), { metric: 'unit_price' });
negativeDiagnosis('ratio-zero-divisor', insufficient('UNDEFINED_RATIO', 2), { metric: 'unit_price',
  transform: rows => rows.map(row => ({ ...row, units: 0n })) });
negativeDiagnosis('nonadditive', insufficient('NON_ADDITIVE_METRIC'), { metric: 'distinct_skus' });
negativeDiagnosis('dimension-denied', fail('rejected', 'ACCESS_DENIED'), { amend: { dimensions: ['day'] } });
negativeDiagnosis('duplicate-grain', fail('failed', 'INVALID_GRAIN', 1), {
  transform: rows => [rows[0], { ...rows[0], duplicate: true }, ...rows.slice(1)],
});

function negativeSeries(id, warning, baseline) {
  scenario(id, `negative/${id}`, { goal: 'discover_anomaly', metric: 'revenue', time_dimension: 'day' }, [7, 7], dates => {
    const count = baseline.filter(value => value !== null).length;
    const rows = [baseline, Array(7).fill(1500n)].flatMap((period, side) => period.flatMap((value, i) =>
      value === null ? [] : [row(dates[side][i], ['East', 'Web', 'Core'], value)]));
    return { rows, expected: { ...insufficient(warning, 2), series: { time_dimension: 'day', bucket: 'day', season_length: 1,
      baseline_buckets: 7, baseline_missing: 7 - count, assessment_buckets: 7, assessment_missing: 0, assessed: 0,
      eligible: [], denominators: { observed: 0, positive: 0, negative: 0 }, anomalies: [], changes: [] } } };
  }, { negative: true });
}
negativeSeries('sparse-reference', 'INSUFFICIENT_BASELINE', [1500n, null, null, 1700n, null, null, null]);
negativeSeries('unsafe-precision', 'UNSAFE_SERIES_VALUE', Array(7).fill(9_007_199_254_740_994n));

function sqlLiteral(value) {
  if (value === null) return 'NULL';
  if (typeof value !== 'string') return String(value);
  return `'${value.replaceAll("'", "''")}'`;
}

export function salesSql(records) {
  return `CREATE TABLE ${dataset}(workspace_id VARCHAR COLLATE NOCASE, id BIGINT, sold_on DATE,
  scenario VARCHAR, included BOOLEAN, region VARCHAR, channel VARCHAR, product VARCHAR, amount DECIMAL(24,2), units BIGINT);
INSERT INTO ${dataset} VALUES\n${records.map(tuple => `(${tuple.map(sqlLiteral).join(',')})`).join(',\n')};`;
}

export const seedSql = salesSql(tuples);
export const fixtureSha256 = createHash('sha256')
  .update(JSON.stringify({ fixtureVersion, seed, definition, policy, cases, seedSql })).digest('hex');

export function freeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
for (const value of [definition, policy, cases]) freeze(value);
