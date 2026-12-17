// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareGroups, comparePeriods, correlate, detectAnomalies, explainChange } from 'akidb-a';
import { runDataQuality } from '../src/data-quality.mjs';
import { decomposeRatioChange } from '../src/ratio-change.mjs';
import { estimateSeasonalTrend } from '../src/trend.mjs';

const script = fileURLToPath(new URL('./support/statistics-reference.py', import.meta.url));
const python = process.platform === 'win32' ? 'python' : 'python3';
const reference = JSON.parse(execFileSync(python, ['-B', script], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }));

function near(actual, expected, tolerance) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${actual} differs from ${expected} by more than ${tolerance}`);
}

test('the preview answer key reconciles with SQLite and rational arithmetic on the original sales', async () => {
  const { cases, seedSql } = await import('../bench/preview-fixtures.mjs');
  const checker = fileURLToPath(new URL('./support/preview-reference.py', import.meta.url));
  const { verified, unphased } = JSON.parse(execFileSync(python, ['-B', checker], {
    input: JSON.stringify({ cases, seedSql }), encoding: 'utf8',
  }));
  assert.deepEqual(verified, { claims: 466, remainders: 109, quality_windows: 70,
    quality_dimensions: 82, series: 64, observations: 2680, alerts: 96, changes: 16 });
  // Compare a single pooled reference distribution to the same frozen
  // injections. No missing day contributes to either denominator.
  const groups = Map.groupBy(cases.filter(entry => entry.expected.series), entry => entry.stratum);
  assert.deepEqual(Object.keys(unphased).sort(), [...groups.keys()].sort());
  for (const [key, group] of groups) {
    const positives = group.reduce((sum, item) => sum + item.expected.series.denominators.positive, 0);
    const negatives = group.reduce((sum, item) => sum + item.expected.series.denominators.negative, 0);
    const hits = group[0].goal.season_length === 1 ? positives : 0;
    assert.deepEqual(unphased[key], { tp: hits, fp: 0, fn: positives - hits, tn: negatives }, key);
  }
});

test('nested ratio weights and both rounding directions agree with Python fractions', () => {
  assert.equal(reference.nested.length, 40);
  for (const { input, parent, expected } of reference.nested) {
    const actual = decomposeRatioChange(input, undefined, parent);
    assert.equal(actual.difference, parent.delta);
    assert.equal(actual.contributions.length, expected.length);
    for (const [i, row] of actual.contributions.entries()) {
      assert.deepEqual(row.key, expected[i].key);
      assert.equal(row.difference, expected[i].difference);
      near(row.share, expected[i].share, Math.max(1, Math.abs(expected[i].share)) * 1e-14);
    }
  }
});

test('seasonal pair medians agree with exact Python fractions across gaps and isolated spikes', async () => {
  assert.equal(reference.trends.length, 24);
  for (const { values, baseline, samples, pairs, slope } of reference.trends) {
    const trend = await estimateSeasonalTrend(values, baseline, samples.map(() => 5));
    assert.equal(trend.pairs, pairs);
    assert.deepEqual(trend.phase_observations, samples);
    near(trend.slope_per_bucket, slope, 1e-14);
  }
});

test('exact distribution distances agree with independent probability overlap above 2^53', async () => {
  assert.equal(reference.distances.length, 24);
  const baseline_period = { start: '2026-01-01', end_exclusive: '2026-01-02' };
  const period = { start: '2026-01-02', end_exclusive: '2026-01-03' };
  const model = { metrics: { count: { aggregation: 'count' } } };
  const request = { metric: 'count', bucket: 'day', time_dimension: 'day', allowed_dimensions: ['region'],
    baseline_period, period, budget: { max_queries: 4 } };
  for (const { before, after, numerator, denominator } of reference.distances) {
    const report = await runDataQuality(model, request, async (window, [field]) => {
      const counts = new Map(window === period ? after : before);
      const row_count = String([...counts.values()].reduce((sum, count) => sum + BigInt(count), 0n));
      const payload = field === 'day' ? { rows: [{ day: window.start, count: row_count }], groups_evaluated: 1 } : {
        rows: [...counts].map(([value, frequency]) => ({ value, frequency })),
        profile: { field, row_count, sampled: false, missing: counts.get(null) ?? '0',
          distinct: String(counts.size - Number(counts.has(null))) },
      };
      return { result: { exact: true, warnings: [], ...payload }, evidence: { evidence_id: field + window.start } };
    });
    assert.deepEqual(report.quality.dimensions[0].distribution_shift, { method: 'total_variation', numerator, denominator });
  }
});

test('UTC instants match independently generated Kathmandu civil intervals and pooled ratios', () => {
  const { request, rows } = reference.periods;
  const actual = comparePeriods(request);
  assert.equal(actual.rows.length, 46);
  for (const [index, expected] of rows.entries()) {
    for (const [key, value] of Object.entries(expected)) assert.equal(actual.rows[index][key], value);
  }
});

test('seasonal reference includes injected spikes, sustained shifts, missing readings and normal periods', t => {
  const { seed, request, phases, spikes, transitions, affected, changes } = reference.seasonal;
  const actual = detectAnomalies(request);
  assert.deepEqual(actual.phases, phases);
  assert.deepEqual(actual.anomalies.map(row => row.index), spikes);
  assert.deepEqual(actual.changes, transitions);
  assert.equal(actual.assessed, 3925);
  const truth = new Set(affected);
  const hits = actual.anomalies.filter(row => truth.has(row.index)).length;
  const falseAlarms = actual.anomalies.length - hits;
  const misses = truth.size - hits;
  assert.deepEqual({ hits, falseAlarms, misses }, { hits: 100, falseAlarms: 2, misses: 1 });
  assert.equal(actual.changes.length, changes.length);
  let exactStarts = 0;
  for (const [i, expected] of changes.entries()) {
    const found = actual.changes[i];
    assert.equal(found.direction, expected.direction);
    if (found.start === expected.start) exactStarts++;
    assert.ok(found.confirmed_at >= expected.start && found.confirmed_at < expected.start + actual.change_window);
  }
  assert.equal(exactStarts, 4);
  t.diagnostic(JSON.stringify({
    seed, baseline: request.baseline.length, assessed: actual.assessed, threshold: actual.threshold,
    shift_threshold: actual.shift_threshold, change_window: actual.change_window,
    precision: hits / actual.anomalies.length, recall: hits / truth.size,
    false_positive_rate: falseAlarms / (actual.assessed - truth.size),
    shifts: changes.length, exact_starts: exactStarts,
  }));
});

test('large signed fixed-scale contributions agree exactly with Python Decimal', () => {
  const { request, difference, contributions } = reference.attribution;
  const result = explainChange(request);
  assert.equal(result.n, 360);
  assert.equal(result.difference, difference);
  assert.deepEqual(result.contributions.map(row => row.difference), contributions);
});

test('64 complete-pair coefficients match Python correlations on values and tied ranks', () => {
  assert.equal(reference.correlations.length, 32);
  for (const sample of reference.correlations) {
    for (const method of ['pearson', 'spearman']) {
      const actual = correlate({ method, x: sample.x, y: sample.y });
      assert.equal(actual.n, sample.n);
      assert.equal(actual.missing, sample.x.length - sample.n);
      near(actual.coefficient, sample[method], 1e-13);
    }
  }
});

test('two-sided Welch tails and simultaneous intervals match independent Student quadrature', () => {
  let tested = 0;
  let discoveries = 0;
  let adjustedAway = 0;
  for (const { request, contrasts } of reference.comparisons) {
    const actual = compareGroups(request);
    assert.equal(actual.family_size, contrasts.length);
    assert.equal(actual.adjustment, 'bonferroni');
    assert.equal(actual.method, 'welch_t');
    assert.equal(actual.alternative, 'two-sided');
    assert.deepEqual(actual.assumptions, [
      'independent_samples', 'approximately_normal_group_means', 'ignorable_missingness',
    ]);
    for (const [i, expected] of contrasts.entries()) {
      const contrast = actual.contrasts[i];
      near(contrast.difference, expected.difference, 1e-13);
      near(contrast.standard_error, expected.standard_error, 1e-13);
      near(contrast.degrees_of_freedom, expected.degrees_of_freedom, 1e-10);
      near(contrast.p_value, expected.p_value, 1e-11);
      near(contrast.p_adjusted, expected.p_adjusted, 1e-11);
      near(contrast.confidence_interval[0], expected.confidence_interval[0], 1e-10);
      near(contrast.confidence_interval[1], expected.confidence_interval[1], 1e-10);
      const alpha = 1 - request.confidence;
      assert.equal(contrast.significant, expected.p_adjusted <= alpha);
      if (contrast.significant) discoveries++;
      if (!contrast.significant && expected.p_value <= alpha) adjustedAway++;
      tested++;
    }
  }
  assert.equal(tested, 14);
  assert.ok(discoveries > 0);
  assert.ok(adjustedAway > 0);
});
