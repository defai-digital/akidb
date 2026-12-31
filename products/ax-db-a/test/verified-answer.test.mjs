// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { gradeAnswer } from '../bench/verified-answer.mjs';
import { expectedWarnings } from '../bench/verified-grader.mjs';
import { cases } from '../bench/verified-fixtures.mjs';

const entries = new Map(cases.map(entry => [entry.id, entry]));
const passed = { correct: true, reason: null };

function answerFor(entry) {
  const { queries, ...answer } = structuredClone(entry.expected);
  if (answer.warnings) answer.warnings = [...expectedWarnings(entry.expected)];
  if (answer.series) {
    const { eligible, denominators, anomalies, trend, ...coverage } = answer.series;
    const points = new Map(eligible.map(point => [point.period, point]));
    answer.series = { ...coverage, anomalies: anomalies.map(alarm => {
      const { phase_samples, baseline_median, baseline_mad, score_min, score_max } = points.get(alarm.period);
      return { ...alarm, phase_samples, baseline_median, baseline_mad, score: (score_min + score_max) / 2 };
    }) };
    if (trend) {
      const { slope_min, slope_max, ...fields } = trend;
      answer.series.trend = { ...fields, slope_per_bucket: (slope_min + slope_max) / 2 };
    }
  }
  return answer;
}

function mutation(id, mutate, reason) {
  const entry = entries.get(id);
  const answer = answerFor(entry);
  mutate(answer, entry);
  assert.deepEqual(gradeAnswer(entry, answer), { correct: false, reason });
}

test('grade all 122 frozen tasks in the common shape without an SDK receipt', () => {
  assert.equal(cases.length, 122);
  for (const entry of cases) {
    const answer = answerFor(entry);
    assert.deepEqual(gradeAnswer(entry, JSON.parse(JSON.stringify(answer))), passed, entry.id);
  }
});

test('require derived warning codes even if all the fixture warning codes are present', () => {
  mutation('quality-empty', answer => {
    answer.warnings = answer.warnings.filter(code => code !== 'EMPTY_POPULATION');
  }, 'WARNINGS');
  mutation('quality-1', answer => {
    answer.warnings = answer.warnings.filter(code => code !== 'MISSING_DIMENSION_VALUES');
  }, 'WARNINGS');
});

test('require exact terminal status and warning keys for partial, suppressed and failed results', () => {
  mutation('dimension-denied', answer => { answer.status = 'failed'; }, 'STATUS');
  mutation('dimension-denied', answer => { answer.error = 'UNKNOWN_DIMENSION'; }, 'ERROR');
  mutation('duplicate-grain', answer => { answer.warnings = []; }, 'ANSWER_SHAPE');
  mutation('diagnosis-capped', answer => { answer.outcome = 'verified'; }, 'OUTCOME');
  mutation('diagnosis-capped', answer => { answer.warnings = []; }, 'WARNINGS');
  mutation('diagnosis-capped', answer => { delete answer.remainders; }, 'ANSWER_SHAPE');
  mutation('coverage-unknown', answer => { answer.claims = []; }, 'ANSWER_SHAPE');
  mutation('quality-empty', answer => { answer.warnings.push('EMPTY_POPULATION'); }, 'WARNINGS');
  const entry = cases.find(item => item.expected.warnings?.length > 1);
  const answer = answerFor(entry);
  answer.warnings.reverse();
  assert.deepEqual(gradeAnswer(entry, answer), passed);
  answer.warnings[1] = answer.warnings[0];
  assert.deepEqual(gradeAnswer(entry, answer), { correct: false, reason: 'WARNINGS' });
});

test('grade exact Decimals, ranking, membership, nested scope and remainders', () => {
  const id = 'unit_price-1';
  mutation(id, answer => { answer.claims[0].delta += '0'; }, 'CLAIM_VALUE');
  mutation(id, answer => { answer.claims[0].delta = Number(answer.claims[0].delta); }, 'CLAIM_VALUE');
  mutation(id, answer => { answer.claims[0].total_delta = '999.00000000'; }, 'CLAIM_VALUE');
  mutation(id, answer => { answer.claims[0].group.region = 'Other'; }, 'CLAIM_VALUE');
  mutation(id, answer => { answer.claims.find(claim => claim.parent_group).parent_group.region = 'Excluded'; }, 'CLAIM_VALUE');
  mutation(id, answer => { answer.claims[2] = answer.claims[1]; }, 'CLAIM_VALUE');
  mutation(id, answer => { answer.claims = answer.claims.toReversed(); }, 'CLAIM_VALUE');
  mutation(id, answer => { answer.claims.push(answer.claims[0]); }, 'CLAIM_SET');
  mutation(id, answer => { answer.remainders[0].dimension = 'private'; }, 'REMAINDER_VALUE');
  mutation(id, answer => { answer.remainders[0].omitted_groups++; }, 'REMAINDER_VALUE');
  mutation(id, answer => { answer.remainders[0].contribution_share += 0.01; }, 'REMAINDER_VALUE');
  mutation(id, answer => { answer.remainders.pop(); }, 'REMAINDER_SET');
});

test('enforce series dates, observed amounts, thresholds and declared tolerance bounds', () => {
  const id = 'spike-1';
  const entry = entries.get(id);
  const answer = answerFor(entry);
  answer.series.anomalies.reverse();
  assert.deepEqual(gradeAnswer(entry, answer), passed);
  const point = entry.expected.series.eligible.find(item => item.period === answer.series.anomalies[0].period);
  for (const endpoint of [point.score_min, point.score_max]) {
    answer.series.anomalies[0].score = endpoint;
    assert.deepEqual(gradeAnswer(entry, answer), passed);
  }
  answer.series.anomalies[0].score = point.score_max + 1e-11;
  assert.deepEqual(gradeAnswer(entry, answer), { correct: false, reason: 'ANOMALY_SCORE' });
  mutation(id, variant => { variant.series.anomalies[0].score = Infinity; }, 'ANOMALY_SCORE');
  mutation(id, variant => { variant.series.anomalies[0].phase_samples++; }, 'ANOMALY_SCORE');
  mutation(id, variant => { variant.series.anomalies[0].observed = Number(variant.series.anomalies[0].observed); }, 'ANOMALY_VALUE');
  mutation(id, variant => { variant.series.anomalies[0].period = '2099-01-01'; }, 'ANOMALY_SET');
  mutation(id, variant => { variant.series.anomalies[1] = variant.series.anomalies[0]; }, 'ANOMALY_SET');
  mutation(id, variant => { variant.series.eligible = []; }, 'SERIES_COVERAGE');
  mutation(id, variant => { variant.series.assessment_missing++; }, 'SERIES_COVERAGE');
  mutation('change-1', variant => { variant.series.changes[0].confirmed_at = '2099-01-01'; }, 'CHANGE_POINTS');
  mutation('trend-1', (variant, entry) => {
    variant.series.trend.slope_per_bucket = entry.expected.series.trend.slope_min - 1e-11;
  }, 'TREND');
  const trendEntry = entries.get('trend-1');
  const trendAnswer = answerFor(trendEntry);
  trendAnswer.series.trend.slope_per_bucket = trendEntry.expected.series.trend.slope_max;
  assert.deepEqual(gradeAnswer(trendEntry, trendAnswer), passed);
  mutation('unsafe-precision', variant => { variant.series.trend = null; }, 'SERIES_COVERAGE');
});

test('reject malformed records, sparse arrays and invented fields without reading accessors', () => {
  assert.deepEqual(gradeAnswer(entries.get('quality-empty'), null), { correct: false, reason: 'ANSWER_SHAPE' });
  mutation('quality-1', answer => { answer.quality = null; }, 'QUALITY_WINDOWS');
  mutation('quality-1', answer => { answer.quality.baseline.row_count = Number(answer.quality.baseline.row_count); }, 'QUALITY_WINDOWS');
  mutation('quality-1', answer => { delete answer.quality.dimensions[0]; }, 'QUALITY_DIMENSIONS');
  mutation('quality-1', answer => { answer.quality.dimensions[1] = answer.quality.dimensions[0]; }, 'QUALITY_DIMENSIONS');
  mutation('quality-1', answer => { answer.quality.dimensions[0].distribution_shift.numerator += '0'; }, 'QUALITY_DIMENSIONS');
  mutation('quality-empty', answer => { answer.quality.dimensions = null; }, 'QUALITY_DIMENSIONS');
  mutation('unit_price-1', answer => { answer.claims.hidden = true; }, 'CLAIM_SET');
  mutation('unit_price-1', answer => { answer.evidence = []; }, 'ANSWER_SHAPE');
  mutation('spike-1', answer => { answer.series.anomalies[0] = null; }, 'ANOMALY_VALUE');
  let read = false;
  mutation('spike-1', answer => {
    Object.defineProperty(answer.series.anomalies[0], 'score', { enumerable: true, get() { read = true; return 4; } });
  }, 'ANOMALY_VALUE');
  assert.equal(read, false);
});
