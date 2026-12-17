// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { detectionLimit, pointLimits } from '../bench/detection-limit.mjs';
import { controls, controlsSha256, runVerifiedControls } from '../bench/verified-controls.mjs';

const frozenSha256 = '05a0d19bc2d72f3b88f82066e86bc5e09bdcc1ba00fad6c56e3efa5ccee38417';

test('freeze the distinct seed, facts and independent control labels', () => {
  assert.equal(controls.version, 'akidb-a-energy-controls-v1');
  assert.equal(controls.seed, 0xac9b40ef);
  assert.equal(controlsSha256, frozenSha256);
  assert.equal(controls.cases.length, 13);
  assert.equal(controls.rows.length, 755);
  for (const entry of controls.cases) {
    const { expected } = entry;
    assert.ok(Object.isFrozen(entry.goal) && Object.isFrozen(expected));
    if (expected.eligible) {
      assert.ok(Object.isFrozen(expected.point_labels) && Object.isFrozen(expected.change_labels));
      assert.equal(expected.eligible.length + expected.missing, expected.assessmentSize);
      assert.ok(expected.point_labels.every(label => expected.eligible.includes(label.period)));
    }
  }
});

test('one threshold cannot split tied scores or discard hidden positives', () => {
  // Recount each attainable set independently, including ties across series.
  function bruteForce(ranked, positives) {
    const result = { max_tp: 0, min_fp_at_recall: null, max_tp_at_precision: null, attainable: false };
    for (const level of new Set(ranked.map(point => point.score))) {
      const selected = ranked.filter(point => point.score >= level);
      const tp = selected.filter(point => point.positive).length;
      const fp = selected.length - tp;
      result.max_tp = Math.max(result.max_tp, tp);
      const recall = tp * 5 >= 4 * positives;
      const precision = tp * 20 >= 17 * selected.length;
      if (recall) result.min_fp_at_recall = Math.min(result.min_fp_at_recall ?? fp, fp);
      if (precision) result.max_tp_at_precision = Math.max(result.max_tp_at_precision ?? 0, tp);
      if (recall && precision) result.attainable = true;
    }
    return result;
  }
  for (const scores of [[], [1], [1, 1], [2, 1, 3, 2, 1], [1, 2, 1, 2, 1, 2, 1]]) {
    for (let mask = 0; mask < 2 ** scores.length; mask++) {
      const ranked = scores.map((score, i) => ({ score, positive: Boolean(mask & (1 << i)) }));
      const visible = ranked.filter(point => point.positive).length;
      for (let total = Math.max(1, visible); total <= visible + 2; total++) {
        assert.deepEqual(pointLimits(ranked, total), bruteForce(ranked, total));
      }
    }
  }
});

test('the meter point goals remain out of reach for a single seasonal MAD threshold', () => {
  const report = detectionLimit();
  assert.equal(report.fixture_sha256, frozenSha256);
  assert.equal(report.positives, 19);
  assert.equal(report.required_tp, 16);
  assert.equal(report.current_threshold, 3.5);
  assert.deepEqual(report.cases.map(c => c.max_displayed_tp), [0, 0, 3, 6, 4]);
  assert.deepEqual(report.with_display_cap, {
    max_tp: 13, min_fp_at_recall: null, max_tp_at_precision: 3, attainable: false,
  });
  assert.deepEqual(report.without_display_cap, {
    max_tp: 19, min_fp_at_recall: 48, max_tp_at_precision: 3, attainable: false,
  });
});

test('independent native controls verify outcomes while retaining detection errors', async () => {
  const report = await runVerifiedControls();
  assert.equal(report.fixture.sha256, frozenSha256);
  assert.equal(report.evaluated, 13);
  assert.equal(report.structurally_correct, 13, JSON.stringify(report.cases.filter(item => !item.structurally_correct)));
  const byId = new Map(report.cases.map(item => [item.id, item]));
  const limits = detectionLimit();
  assert.deepEqual(limits.goals, report.goals);
  for (const { id, eligible, positives, tp, fp } of limits.cases) {
    const measured = byId.get(id).detection.points;
    assert.deepEqual([measured.tp, measured.fp, measured.fn, measured.tn],
      [tp, fp, positives - tp, eligible - positives - fp], id);
  }
  const comparison = byId.get('welch-independent');
  assert.deepEqual(comparison.comparison.contrasts.map(item => item.significant), [true, true, false]);
  assert.deepEqual(comparison.comparison.groups.map(item => item.n), [6, 5, 4]);
  assert.ok(byId.get('welch-underpowered').warnings.includes('INSUFFICIENT_SAMPLE'));
  assert.ok(byId.get('welch-overlap').warnings.includes('OVERLAPPING_UNITS'));
  assert.equal(byId.get('population-pass').owner_reads, 4);
  assert.equal(byId.get('population-gap-low').owner_reads, 2);
  assert.equal(byId.get('population-budget').owner_reads, 0);
  assert.deepEqual(byId.get('ratio-increasing-denominator').ratio,
    { total: '-0.01363636', ranked: [['west', '0.07090909']], remainder: '-0.08454545' });
  assert.deepEqual(byId.get('ratio-decreasing-denominator').ratio,
    { total: '0.01363636', ranked: [['west', '-0.07090909'], ['north', '0.05659091']], remainder: '0.02795454' });

  for (const { id, expected } of controls.cases.filter(entry => entry.expected.eligible)) {
    const { points, changes } = byId.get(id).detection;
    assert.equal(points.tp + points.fn, expected.point_labels.length);
    assert.equal(points.tn + points.fp, expected.eligible.length - expected.point_labels.length);
    assert.equal(points.missed.length, points.fn);
    assert.equal(points.false_alerts.length, points.fp);
    assert.equal(changes.matched + changes.missed.length, expected.change_labels.length);
    for (const { label, reported, start_delay_days } of changes.overlap_diagnostics) {
      assert.ok(changes.missed.some(value => JSON.stringify(value) === JSON.stringify(label)));
      assert.ok(changes.false_alerts.some(value => JSON.stringify(value) === JSON.stringify(reported)));
      assert.ok(Number.isInteger(start_delay_days));
    }
  }
  const { tp, fp, fn, tn, precision, recall, fpr } = report.detection.points;
  assert.deepEqual(report.goals, { minimum_precision: 0.85, minimum_recall: 0.80 });
  assert.equal(report.detection_goals_met, precision >= 0.85 && recall >= 0.80);
  assert.equal(tp + fn, 19);
  assert.equal(fp + tn, 215);
  assert.equal(precision, tp + fp ? tp / (tp + fp) : null);
  assert.equal(recall, tp / (tp + fn));
  assert.equal(fpr, fp / (fp + tn));
});
