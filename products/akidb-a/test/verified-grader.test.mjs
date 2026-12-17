// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import test from 'node:test';
import { registerDataset, startAnalysis } from 'akidb-a';
import { cases, definition, policy, seedSql } from '../bench/verified-fixtures.mjs';
import { gradeSession } from '../bench/verified-grader.mjs';
import { gradeAnswer, projectAnswer } from '../bench/verified-answer.mjs';
import { resultFingerprint } from '../src/analysis-fingerprint.mjs';
import { loadEngine, withDirect, withFixture } from './support/duckdb.mjs';

test('grade the frozen holdout and identify incorrect values and evidence chains', async t => {
  const engine = loadEngine();
  const model = registerDataset(definition);
  const sessions = new Map();
  await withFixture(engine, seedSql, path => withDirect(engine, path, async read => {
    for (const entry of cases) {
      const host = { allow_ratio_contributions: entry.allow_ratio_contributions,
        authorize: () => ({ ...policy, ...entry.grant, dataset: model, read }) };
      let session;
      try { session = await (await startAnalysis(model, entry.goal, host)).result; }
      catch (error) { session = { status: 'rejected', error: error.code }; }
      const grade = gradeSession(entry, session);
      assert.equal(grade.correct, true, `${entry.id}: ${grade.reason}`);
      assert.equal(grade.reason, null);
      const answer = projectAnswer(JSON.parse(JSON.stringify(session)));
      assert.equal(gradeAnswer(entry, answer).reason, null, entry.id);
      assert.equal(grade.evidence.verified, grade.evidence.published);
      assert.equal(grade.evidence.published, session.result?.evidence.length ?? 0);
      if (entry.expected.series) {
        const { positive, negative } = entry.expected.series.denominators;
        assert.deepEqual(grade.detection, { tp: positive, fp: 0, fn: 0, tn: negative }, entry.id);
      }
      sessions.set(entry.id, { entry, session });
    }
  }));

  function altered(id, mutate) {
    const { entry, session } = sessions.get(id);
    const copy = structuredClone(session);
    mutate(copy);
    return gradeSession(entry, copy);
  }

  await t.test('check refusals and terminal shape', () => {
    assert.equal(altered('dimension-denied', copy => { copy.error = 'INVALID_REQUEST'; }).reason, 'STATUS');
    assert.equal(altered('dimension-denied', copy => { copy.result = {}; }).reason, 'UNEXPECTED_RESULT');
    assert.equal(altered('diagnosis-capped', copy => { copy.result.outcome = 'verified'; }).reason, 'OUTCOME');
    assert.equal(altered('diagnosis-capped', copy => { copy.result.warnings.push('COVERAGE_UNKNOWN'); }).reason, 'WARNINGS');
    assert.equal(altered('diagnosis-depth', copy => { copy.budget_usage.depth++; }).reason, 'QUERY_DEPTH');
  });

  await t.test('bind exact diagnostic values, parents and paired evidence', () => {
    assert.equal(altered('unit_price-1', copy => { copy.result.claims[0].delta = '0.00000001'; }).reason, 'CLAIM_VALUE');
    assert.equal(altered('unit_price-1', copy => { copy.result.claims.pop(); }).reason, 'CLAIM_SET');
    assert.equal(altered('unit_price-1', copy => { copy.result.remainders[0].omitted_groups++; }).reason, 'REMAINDER_VALUE');
    assert.equal(altered('unit_price-1', copy => {
      copy.result.claims.find(claim => claim.parent_claim_id).parent_claim_id = copy.result.claims[0].claim_id;
    }).reason, 'CLAIM_PARENT');
    const links = altered('unit_price-1', copy => {
      const nested = copy.result.claims.find(claim => claim.parent_claim_id);
      nested.evidence_ids.reverse();
    });
    assert.equal(links.reason, 'EVIDENCE_LINK');
    assert.ok(links.evidence.verified < links.evidence.published);
    assert.equal(altered('unit_price-1', copy => { copy.result.evidence[0].window = 'assessment'; }).reason, 'EVIDENCE_SCOPE');
    assert.equal(altered('unit_price-1', copy => { copy.result.manifest.source.snapshot_id = 'other'; }).reason, 'MANIFEST');
    assert.equal(altered('unit_price-1', copy => { copy.result.manifest.metric.version++; }).reason, 'MANIFEST');
  });

  await t.test('bound anomaly and trend accuracy and preserve eligible point denominators', () => {
    const observed = sessions.get('spike-1').entry.expected.series;
    const falsePeriod = observed.eligible.find(point => !observed.anomalies.some(alarm => alarm.period === point.period));
    const wrongDate = altered('spike-1', copy => { copy.result.series.anomalies[0].period = falsePeriod.period; });
    assert.equal(wrongDate.reason, 'ANOMALY_VALUE');
    assert.deepEqual(wrongDate.detection, { tp: 1, fp: 1, fn: 1, tn: observed.denominators.negative - 1 });
    assert.equal(altered('spike-1', copy => { copy.result.series.anomalies[0].score *= 2; }).reason, 'ANOMALY_SCORE');
    assert.equal(altered('change-1', copy => { copy.result.series.changes[0].confirmed_at = '2090-01-01'; }).reason, 'CHANGE_POINTS');
    assert.equal(altered('trend-1', copy => { copy.result.series.trend.slope_per_bucket += 1; }).reason, 'TREND');
    assert.equal(altered('trend-2', copy => { copy.result.series.method.phases[0].assessment_samples++; }).reason, 'SERIES_METHOD');
    assert.equal(altered('trend-2', copy => { copy.result.series.method.threshold = 2; }).reason, 'SERIES_METHOD');
    assert.equal(altered('trend-2', copy => { delete copy.result.series.method; }).reason, 'SERIES_COVERAGE');
    assert.equal(altered('trend-2', copy => { copy.result.series.method = ['a', 'b']; }).reason, 'SERIES_METHOD');
    assert.equal(altered('trend-2', copy => { copy.result.series.method = 'seasonal_mad'; }).reason, 'SERIES_METHOD');
  });

  await t.test('independently bind the report to its request, semantics, graph and canonical digest', () => {
    assert.equal(altered('quality-1', copy => { copy.request.period.start = '2000-01-01'; }).reason, 'MANIFEST');
    assert.equal(altered('quality-1', copy => {
      copy.result.manifest.semantics.dimensions[0].version++;
    }).reason, 'MANIFEST');
    assert.equal(altered('spike-1', copy => { copy.result.manifest.plan_fingerprint = '0'.repeat(64); }).reason, 'MANIFEST');
    assert.equal(altered('unit_price-1', copy => { copy.result.claim_graph[0].path = '/'; }).reason, 'CLAIM_GRAPH');
    assert.equal(altered('trend-1', copy => { copy.result.claim_graph[1].evidence_indices.reverse(); }).reason, 'CLAIM_GRAPH');
    for (const id of ['spike-1', 'unit_price-1', 'quality-1']) {
      const badHash = altered(id, copy => { copy.result.manifest.result_fingerprint = '0'.repeat(64); });
      assert.equal(badHash.reason, 'RESULT_FINGERPRINT');
      assert.equal(badHash.evidence.verified, 0);
    }
  });

  await t.test('reject incorrect queries and extra numbers even when a writer rehashes its output', () => {
    function rehashed(id, mutate) {
      return altered(id, copy => {
        mutate(copy.result);
        copy.result.manifest.result_fingerprint = resultFingerprint(copy.request, copy.result);
      });
    }
    for (const id of ['unit_price-1', 'spike-1', 'quality-1']) {
      const forged = rehashed(id, result => { result.evidence.at(-1).query_fingerprint = 'a'.repeat(64); });
      assert.equal(forged.reason, 'EVIDENCE_SCOPE');
      assert.equal(forged.evidence.verified, 0);
    }
    assert.equal(rehashed('unit_price-1', result => {
      const [before, after] = result.evidence.slice(-2);
      [before.query_fingerprint, after.query_fingerprint] = [after.query_fingerprint, before.query_fingerprint];
    }).reason, 'EVIDENCE_SCOPE');
    assert.equal(rehashed('unit_price-1', result => { result.claims[0].share_pct = 999; }).reason, 'CLAIM_VALUE');
    assert.equal(rehashed('spike-1', result => { result.series.anomalies[0].value = 0; }).reason, 'ANOMALY_SCORE');
    const outside = rehashed('spike-1', result => {
      result.series.anomalies.push({ ...result.series.anomalies[0], period: '1900-01-01' });
    });
    assert.equal(outside.reason, 'ANOMALY_SET');
    assert.equal(outside.detection.out_of_scope, 1);
  });

  await t.test('verify quality counts and both distribution evidence queries', () => {
    assert.equal(altered('quality-1', copy => { copy.result.quality.baseline.row_count = '0'; }).reason, 'QUALITY_WINDOWS');
    assert.equal(altered('quality-1', copy => {
      copy.result.quality.dimensions[0].distribution_shift.numerator = '999';
    }).reason, 'QUALITY_DIMENSIONS');
    assert.equal(altered('quality-1', copy => {
      copy.result.quality.dimensions[0].evidence_ids = copy.result.quality.evidence_ids;
    }).reason, 'EVIDENCE_LINK');
  });
});
