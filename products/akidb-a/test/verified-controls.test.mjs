// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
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

test('independent native controls verify outcomes while retaining detection errors', async () => {
  const report = await runVerifiedControls();
  assert.equal(report.fixture.sha256, frozenSha256);
  assert.equal(report.evaluated, 13);
  assert.equal(report.structurally_correct, 13, JSON.stringify(report.cases.filter(item => !item.structurally_correct)));
  const byId = new Map(report.cases.map(item => [item.id, item]));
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
