// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { detectAnomalies } from '../src/series.mjs';
import { seasonalMad } from '../src/anomaly-method.mjs';
import { isEntry } from './entry.mjs';
import { checkControlsFixture, controls, controlsSha256, detectionGoals } from './verified-controls.mjs';

// A strict, positive point threshold selects a prefix of the ranked list.
// Evaluate only complete groups of tied scores. Keep all injected dates in
// the denominator, including those outside the displayed top K.
export function pointLimits(ranked, positives) {
  const sorted = ranked.toSorted((a, b) => b.score - a.score);
  let tp = 0, minFp = null, maxTp = null;
  for (const [i, item] of sorted.entries()) {
    if (item.positive) tp++;
    if (item.score === sorted[i + 1]?.score) continue;
    const fp = i + 1 - tp;
    if (tp / positives >= detectionGoals.minimum_recall) minFp ??= fp;
    if (tp / (i + 1) >= detectionGoals.minimum_precision) maxTp = tp;
  }
  return { max_tp: tp, min_fp_at_recall: minFp, max_tp_at_precision: maxTp,
    attainable: maxTp !== null && maxTp / positives >= detectionGoals.minimum_recall };
}

const dateAt = (start, i) => new Date(Date.parse(start) + i * 86_400_000).toISOString().slice(0, 10);

function rankSeries({ id, goal, expected }) {
  // Reconstruct the same exact daily sums as the synthetic meter SQL.
  const amounts = new Map();
  for (const [workspace, , date, scenario, admitted, , , cents] of controls.rows) {
    if (scenario !== id || workspace !== controls.policy.workspace_id || !admitted) continue;
    const total = (amounts.get(date) ?? 0) + cents;
    assert.ok(Number.isSafeInteger(total));
    amounts.set(date, total);
  }
  const readings = (start, size) => Array.from({ length: size }, (_, i) => {
    const date = dateAt(start, i);
    return amounts.has(date) ? amounts.get(date) / 100 : null;
  });
  const baseline = readings(goal.baseline_period.start, expected.baselineSize);
  const values = readings(goal.period.start, expected.assessmentSize);
  const labels = new Set(expected.point_labels.map(label => label.period));
  const dates = values.map((_, i) => dateAt(goal.period.start, i));
  assert.deepEqual(dates.filter((_, i) => values[i] !== null), expected.eligible);
  // The smallest positive threshold enumerates all points that can fire.
  // This control set has no zero-MAD phases or unassessable observations.
  const result = detectAnomalies({ baseline, values, season_length: goal.season_length, threshold: Number.MIN_VALUE });
  assert.equal(result.assessed, expected.eligible.length);
  assert.ok(result.phases.every(phase => phase.mad > 0));
  const ranked = result.anomalies.map(({ index, score }) => ({
    index, score: Math.abs(score), positive: labels.has(dates[index]),
  })).sort((a, b) => b.score - a.score || a.index - b.index);
  const displayed = ranked.slice(0, goal.budget.top_k);
  const current = displayed.filter(point => point.score > seasonalMad.threshold);
  const tp = current.filter(point => point.positive).length;
  return { ranked, displayed, summary: { id, eligible: result.assessed, positives: labels.size,
    top_k: goal.budget.top_k, tp, fp: current.length - tp,
    max_displayed_tp: displayed.filter(point => point.positive).length } };
}

export function detectionLimit() {
  checkControlsFixture();
  const series = controls.cases.filter(entry => entry.expected.eligible).map(rankSeries);
  const cases = series.map(item => item.summary);
  const positives = cases.reduce((n, row) => n + row.positives, 0);
  return { format: 'akidb-a-meter-detection-limit-v1', fixture_sha256: controlsSha256,
    goals: detectionGoals, positives, required_tp: Math.ceil(positives * detectionGoals.minimum_recall),
    current_threshold: seasonalMad.threshold, cases,
    with_display_cap: pointLimits(series.flatMap(item => item.displayed), positives),
    without_display_cap: pointLimits(series.flatMap(item => item.ranked), positives) };
}

if (isEntry(import.meta)) {
  const report = detectionLimit();
  console.log(JSON.stringify(report, null, 2));
  if (!report.with_display_cap.attainable) process.exitCode = 1;
}
