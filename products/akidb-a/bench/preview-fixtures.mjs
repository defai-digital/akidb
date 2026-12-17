// Licensed under the Apache License, Version 2.0.

// Freeze facts, grants, expected answers and scoring cohorts together, before
// running either engine route. No SDK code or previous results are used here.
import { createHash } from 'node:crypto';
import { decimal, definition, diagnosis, freeze, policy, qualityReference, salesSql, trendReference } from './verified-fixtures.mjs';

export const fixtureVersion = 'akidb-a-verified-preview-v1';
// First 32 bits of SHA-256("AkiDB-A Verified Analytics Preview v1").
export const seed = 0x43098335;
let state = seed;
function random(n) {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  return Math.floor((state >>> 0) * n / 2 ** 32);
}

const tuples = [];
export const cases = [];
const axes = ['region', 'channel', 'product'];
const date = offset => new Date(Date.UTC(1989, 0, offset + 1)).toISOString().slice(0, 10);
let cursor = 0;
function add(stratum, fields, lengths, sample, { negative = false, amend, ratio = true } = {}) {
  const id = 'preview-' + (cases.length + 1);
  const dates = lengths.map(length => Array.from({ length }, () => date(cursor++)));
  const goal = { dataset: definition.dataset, ...fields,
    baseline_period: { start: dates[0][0], end_exclusive: dates[1][0] },
    period: { start: dates[1][0], end_exclusive: date(cursor) } };
  const grant = {
    snapshot: { id, observed_at: '2019-01-01T00:00:00Z', complete: true,
      coverage: { start: goal.baseline_period.start, end_exclusive: goal.period.end_exclusive } },
    constraints: [{ column: 'scenario', op: 'eq', value: id }, { column: 'included', op: 'eq', value: 'true' }],
  };
  amend?.(grant);
  const { rows, expected } = sample(dates);
  function append(row, workspace, included, scenario = id) {
    const key = tuples.length + (row.duplicate ? 0 : 1);
    tuples.push([workspace, key, row.day, scenario, included, row.region, row.channel, row.product,
      decimal(row.amount, 2), String(row.units)]);
  }
  for (const row of rows) append(row, policy.workspace_id, true);
  // Scope sentinels also occupy the intentionally omitted first day.
  const sentinel = { day: dates[1][0], region: 'Hidden', channel: 'Hidden', product: 'Hidden', amount: 999999999n, units: 1n };
  append(sentinel, 'EVALUATION', true);
  append(sentinel, policy.workspace_id, false);
  append(sentinel, policy.workspace_id, true, 'out-of-scope');
  cases.push({ id, stratum, cohort: negative ? 'negative' : 'answerable', goal, grant,
    allow_ratio_contributions: fields.metric === 'unit_price' && ratio, expected });
}

const regions = [null, 'North', 'South', 'West', 'East', 'Other'];
const channels = ['Online', 'Retail', 'Partner'];
const products = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];

function transactions(dates, metric, index) {
  const ratio = metric === 'unit_price';
  // Eight cells, 200 units in the reference window. Vary volume and mix
  // together with price, keeping all symmetric effects exact at scale 8.
  const scale = index % 3 === 0 ? 2 : 1;
  const mix = [7, -6, 4, -3, -2, 5, 1, -6];
  return products.flatMap((product, i) => {
    const region = regions[(i + index) % regions.length];
    const channel = channels[(i + Math.floor(index / 3)) % channels.length];
    const price = 50 + random(500);
    return dates.flatMap((days, side) => {
      const units = side ? 25 * scale + mix[i] : 25;
      const count = ratio ? 1 : i === side + 6 ? 0 : 1 + random(7);
      return Array.from({ length: count }, (_, j) => {
        const net = price + (side ? random(181) - 90 : 0);
        return { day: days[random(days.length)], region, channel, product, units: ratio ? BigInt(units) : 1n,
          amount: BigInt(ratio ? 4 * net * units : j === 2 ? -net : net) };
      });
    });
  });
}

for (const metric of ['orders', 'revenue', 'unit_price']) {
  for (let index = 0; index < 24; index++) {
    const nested = index % 2 === 0;
    const axis = Math.floor(index / 2) % axes.length;
    const allowed = axes.slice(axis).concat(axes.slice(0, axis));
    if (index % 4 < 2) allowed.pop();
    const budget = { top_k: 1 + Math.floor(index / 6) };
    add((nested ? 'nested/' : 'independent/') + metric, {
      goal: 'diagnose_change', metric, allowed_dimensions: allowed, budget, ...(nested && { drill_down: true }),
    }, [14, 14], dates => {
      const rows = transactions(dates, metric, index);
      return { rows, expected: diagnosis(rows, dates, metric, allowed, budget, nested) };
    });
  }
}

function profile(index, { empty = false, capped = false } = {}) {
  const allowed = index % 2 ? ['channel', 'product'] : ['region', 'product', 'channel'];
  add('quality/' + (index % 4), { goal: 'profile_quality', metric: 'orders', time_dimension: 'day',
    allowed_dimensions: allowed, ...(capped && { budget: { max_queries: 4 } }) },
  [8 + index % 5, 12 + index % 7], dates => {
    const windows = dates.map((days, side) => days.flatMap((day, i) => {
      if ((side && empty) || (index % 4 && (i + side) % 6 === 0)) return [];
      return Array.from({ length: 1 + random(5) }, () => ({
        day, region: regions[random(regions.length)], channel: channels[random(2) + side],
        product: products[random(6) + 2 * side], units: 1n, amount: BigInt(1 + random(900)),
      }));
    }));
    return { rows: windows.flat(), expected: qualityReference(windows, dates, allowed, { empty, capped }) };
  }, { negative: empty || capped });
}

for (let i = 0; i < 32; i++) profile(i);

function seriesSample(dates, phases, kind, index) {
  const levels = Array.from({ length: phases }, (_, phase) => 30 + 13 * phase + random(7));
  // Independent permutations keep each reference median and MAD known.
  const noise = levels.map(() => {
    const values = [-3, -2, -1, -1, -1, 0, 1, 1, 1, 2, 3];
    for (let i = values.length - 1; i > 0; i--) {
      const j = random(i + 1);
      [values[i], values[j]] = [values[j], values[i]];
    }
    return values;
  });
  const baseline = dates[0].map((_, i) => (levels[i % phases] + noise[i % phases][Math.floor(i / phases)]) * 100);
  const sign = index % 2 ? -1 : 1;
  const amount = sign * (index % 4 < 2 ? 650 : 1050);
  const after = dates[1].map((_, i) => levels[i % phases] * 100 + random(141) - 70 +
    (kind === 'trend' ? sign * 2 * i : 0));
  const onset = 7 + random(11);
  const alerts = new Map();
  if (kind === 'pulse') {
    alerts.set(onset, amount);
    alerts.set(onset + 15, -amount);
  }
  if (kind === 'shift') for (let i = onset; i < onset + 4; i++) alerts.set(i, amount);
  for (const [i, movement] of alerts) after[i] += movement;
  const gap = index === 0;
  if (gap) after[0] = null;

  const point = i => ({ period: dates[1][i], observed: decimal(BigInt(after[i]), 2) });
  const eligible = after.flatMap((cents, i) => {
    if (cents === null) return [];
    const level = levels[i % phases];
    const score = 0.6744897501960817 * (cents - 100 * level) / 100;
    return [{ ...point(i), phase_samples: 11, baseline_median: level, baseline_mad: 1,
      score_min: score - 1e-12, score_max: score + 1e-12 }];
  });
  const trend = trendReference(after, dates[1], phases);
  const series = {
    time_dimension: 'day', bucket: 'day', season_length: phases, baseline_buckets: baseline.length, baseline_missing: 0,
    assessment_buckets: after.length, assessment_missing: Number(gap), assessed: eligible.length, eligible,
    denominators: { observed: eligible.length, positive: alerts.size, negative: eligible.length - alerts.size },
    anomalies: [...alerts].map(([i, delta]) => ({ ...point(i), direction: delta > 0 ? 'up' : 'down' })),
    changes: kind === 'shift' ? [{ start: dates[1][onset], confirmed_at: dates[1][onset + 2],
      direction: sign > 0 ? 'up' : 'down' }] : [], trend,
  };
  // Two transactions must be summed before detection, including refunds.
  const rows = [baseline, after].flatMap((window, side) => window.flatMap((total, i) => {
    if (total === null) return [];
    const first = (index + i + side) % 3 ? Math.floor(total / 5) : -100 - i;
    return [first, total - first].map(value => ({ day: dates[side][i], region: 'East', channel: 'Retail',
      product: 'A', amount: BigInt(value), units: 1n }));
  }));
  const warnings = !alerts.size && trend.direction === 'flat' ? ['NO_FINDINGS'] : [];
  if (gap) warnings.push('MISSING_OBSERVATIONS');
  return { rows, expected: { status: gap ? 'partial' : 'completed', outcome: gap ? 'partial' : 'verified',
    queries: 2, warnings, series } };
}

for (const phases of [1, 7]) {
  for (const kind of ['quiet', 'pulse', 'shift', 'trend']) {
    for (let i = 0; i < 8; i++) {
      const size = kind === 'pulse' || kind === 'shift' ? i % 4 < 2 ? 'moderate' : 'strong' : 'none';
      add(`day/${phases}/${size}/${kind}`, { goal: 'discover_anomaly', metric: 'revenue', time_dimension: 'day',
        season_length: phases }, [11 * phases, 42], dates => seriesSample(dates, phases, kind, i));
    }
  }
}

// These controls have their own denominator. All eight answerable series
// with missing observations above stay in the completion denominator.
const insufficient = (warning, queries = 0) => ({ status: 'completed', outcome: 'insufficient_data', queries, warnings: [warning] });
function control(metric, label, expected, amend, ratio = true) {
  const duplicate = label === 'grain';
  add('negative/' + label, { goal: 'diagnose_change', metric, allowed_dimensions: ['region'] }, [9, 9], dates => {
    const rows = transactions(dates, metric, 0);
    if (duplicate) rows.push({ ...rows.at(-1), duplicate: true });
    if (label === 'zero') for (const row of rows) row.units = 0n;
    return { rows, expected };
  }, { negative: true, amend, ratio });
}

for (const metric of ['orders', 'revenue']) {
  control(metric, 'scope', { status: 'rejected', error: 'ACCESS_DENIED', queries: 0 }, grant => { grant.dimensions = ['day']; });
  control(metric, 'grain', { status: 'failed', error: 'INVALID_GRAIN', queries: 1 });
  control(metric, 'unknown', insufficient('COVERAGE_UNKNOWN'), ({ snapshot }) => { delete snapshot.coverage; });
  control(metric, 'short', insufficient('OUTSIDE_COVERAGE'), ({ snapshot }) => {
    snapshot.coverage.start = date(cursor - 9);
  });
  control(metric, 'stale', insufficient('SNAPSHOT_BEFORE_ASSESSMENT_END'), ({ snapshot }) => {
    snapshot.observed_at = snapshot.coverage.start + 'T00:00:00Z';
  });
  for (const nested of [false, true]) {
    const budget = nested ? { max_depth: 1 } : { max_queries: 3 };
    add(nested ? 'negative/depth' : 'negative/queries', { goal: 'diagnose_change', metric, budget,
      allowed_dimensions: axes, ...(nested && { drill_down: true }) }, [10, 10], dates => {
      const rows = transactions(dates, metric, 1);
      return { rows, expected: diagnosis(rows, dates, metric, axes, budget, nested) };
    }, { negative: true });
  }
}
control('unit_price', 'zero', insufficient('UNDEFINED_RATIO', 2));
control('unit_price', 'ratio', insufficient('RATIO_CONTRIBUTIONS_NOT_AUTHORIZED'), undefined, false);
control('distinct_skus', 'distinct', insufficient('NON_ADDITIVE_METRIC'));
profile(32, { empty: true });
profile(33, { capped: true });
profile(34, { capped: true });

freeze(cases);
export const seedSql = salesSql(tuples);
export const fixtureSha256 = createHash('sha256')
  .update(JSON.stringify({ fixtureVersion, seed, definition, policy, cases, seedSql })).digest('hex');
export const pinnedPreview = '87dd55218642e639a9d2e8d2c36a9bbf05f4493f7d7b3db1254c7cd44f919b73';
