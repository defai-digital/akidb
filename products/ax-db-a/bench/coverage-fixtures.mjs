// Licensed under the Apache License, Version 2.0.

// A separate matched experiment. The release holdout keeps its original
// labels, including the fifteen partial answers in its completion denominator.
import { createHash } from 'node:crypto';
import { definition, freeze, policy, salesSql, trendReference } from './verified-fixtures.mjs';

export const fixtureVersion = 'akidb-a-day-coverage-v1';
export const seed = 0x7a632d11;
let state = seed;
const next = n => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) % n;
const date = day => new Date(Date.UTC(1972, 1, day + 1)).toISOString().slice(0, 10);
const money = cents => (cents / 100).toFixed(2);
const rows = [];
export const pairs = [];

function addPair(phases, kind, sign, strength, omission) {
  const first = pairs.length * 112;
  const baseline = 9 * phases;
  const days = Array.from({ length: 42 }, (_, i) => date(first + baseline + i));
  const goal = { goal: 'discover_anomaly', dataset: definition.dataset, metric: 'revenue', time_dimension: 'day',
    season_length: phases, baseline_period: { start: date(first), end_exclusive: days[0] },
    period: { start: days[0], end_exclusive: date(first + baseline + days.length) } };
  // Every phase has median level and median absolute deviation one dollar.
  const levels = Array.from({ length: phases }, () => 50 + next(150));
  const offsets = [-2, -1, 0, 1, 2, -1, 0, 1, 0];
  const pivot = 12 + next(14);
  const movement = sign * strength;
  const alerts = new Map();
  if (kind === 'pulse' || kind === 'reversal') alerts.set(pivot, movement);
  if (kind === 'reversal') alerts.set(pivot + 7, -movement);
  if (kind === 'shift') for (let i = pivot; i < pivot + 3; i++) alerts.set(i, movement);
  const missingIndex = [0, kind === 'shift' ? pivot + 1 : pivot, days.length - 1][omission];
  const missing = days[missingIndex];
  const cents = days.map((_, i) => 100 * (levels[i % phases] + (alerts.get(i) ?? 0)) +
    (kind === 'trend' ? sign * (strength / 6) * i : 0));

  function scenario(gap) {
    const cohort = gap ? 'gap' : 'full';
    const id = `coverage-${pairs.length + 1}-${cohort}`;
    const grant = {
      snapshot: { id, observed_at: '2015-01-01T00:00:00Z', complete: true,
        coverage: { start: goal.baseline_period.start, end_exclusive: goal.period.end_exclusive } },
      constraints: [{ column: 'scenario', op: 'eq', value: id }, { column: 'included', op: 'eq', value: 'true' }],
    };
    function record(day, amount, workspace = policy.workspace_id, included = true) {
      rows.push([workspace, 9_007_199_254_740_993n + BigInt(rows.length), day, id, included, null, 'Store', 'Core',
        money(amount), 1]);
    }
    for (let i = 0; i < baseline; i++) {
      record(date(first + i), 100 * (levels[i % phases] + offsets[Math.floor(i / phases)]));
    }
    // The catalog enforces binary workspace matching even for NOCASE
    // columns. Neither the case variant nor the excluded sale may fill a gap.
    record(missing, 10_000_000, policy.workspace_id.toUpperCase());
    record(missing, 10_000_000, policy.workspace_id, false);
    const observed = cents.slice();
    if (gap) observed[missingIndex] = null;
    const eligible = [];
    const anomalies = [];
    for (const [i, amount] of observed.entries()) {
      if (amount === null) continue;
      record(days[i], amount + 37);
      record(days[i], -37);
      const center = levels[i % phases];
      const score = (amount - center * 100) * 0.6744897501960817 / 100;
      const point = { period: days[i], observed: money(amount) };
      eligible.push({ ...point, phase_samples: offsets.length, baseline_median: center, baseline_mad: 1,
        score_min: score - 1e-12, score_max: score + 1e-12 });
      if (alerts.has(i)) anomalies.push({ ...point, direction: alerts.get(i) > 0 ? 'up' : 'down' });
    }
    const changes = kind === 'shift' && !(gap && omission === 1) ? [
      { start: days[pivot], confirmed_at: days[pivot + 2], direction: sign > 0 ? 'up' : 'down' },
    ] : [];
    const trend = trendReference(observed, days, phases);
    const warnings = gap ? ['MISSING_OBSERVATIONS'] : [];
    if (!anomalies.length && trend.direction === 'flat') warnings.push('NO_FINDINGS');
    const series = { time_dimension: 'day', bucket: 'day', season_length: phases, baseline_buckets: baseline,
      baseline_missing: 0, assessment_buckets: days.length, assessment_missing: Number(gap), assessed: eligible.length,
      eligible, anomalies, changes, trend, denominators: { observed: eligible.length, positive: anomalies.length,
        negative: eligible.length - anomalies.length } };
    return { id, cohort, stratum: `${kind}/${phases}/${strength}`, goal, grant, allow_ratio_contributions: false,
      expected: { status: gap ? 'partial' : 'completed', outcome: gap ? 'partial' : 'verified', queries: 2, warnings, series } };
  }
  pairs.push({ full: scenario(false), gap: scenario(true), missing });
}

for (const phases of [1, 7]) {
  for (const kind of ['level', 'pulse', 'reversal', 'shift', 'trend']) {
    for (const sign of [-1, 1]) {
      for (const strength of [6, 12]) {
        for (const omission of [0, 1, 2]) addPair(phases, kind, sign, strength, omission);
      }
    }
  }
}

freeze(pairs);
export const seedSql = salesSql(rows);
export const fixtureSha256 = createHash('sha256')
  .update(JSON.stringify({ fixtureVersion, seed, definition, policy, pairs, seedSql })).digest('hex');
