// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareGroups, comparePeriods, correlate, detectAnomalies, explainChange } from 'akidb-a';

const rejects = (operation, code = 'INVALID_REQUEST') =>
  assert.throws(operation, { name: 'AnalysisError', code });
const day = { start: '2024-03-09', end_exclusive: '2024-03-12', bucket: 'day', timezone: 'America/New_York',
  aggregation: 'sum', observations: [] };
const reading = (at, value) => ({ at, value });
const group = (name, values) => ({ name, values });
const design = 'independent';

test('civil buckets keep the Gregorian era when an offset crosses year one', () => {
  const range = { ...day, start: '0001-01-01', end_exclusive: '0002-01-01', timezone: 'UTC' };
  const first = comparePeriods({ ...range, observations: [reading('0001-01-01T00:00:00Z', 12)] });
  assert.equal(first.rows[0].value, 12);
  assert.equal(first.rows[0].period, '0001-01-01');
  // The previous era also has a year numbered one. Dropping the era
  // would silently admit the observation into the last day of this range.
  rejects(() => comparePeriods({ ...range, observations: [reading('0001-01-01T00:00:00+01:00', 5)] }));
});

test('civil days follow spring and fall DST boundaries across offsets and out-of-order readings', () => {
  const spring = comparePeriods({ ...day, observations: [
    reading('2024-03-11T04:00:00Z', 9), reading('2024-03-10T04:59:59.999999999Z', 1),
    reading('2024-03-11T03:59:59-00:01', 2), reading('2024-03-10T05:00:00Z', 5),
    reading('2024-03-11T03:59:59.999999999Z', 3),
  ] });
  assert.deepEqual(spring.rows.map(r => [r.period, r.n, r.value]), [
    ['2024-03-09', 1, 1], ['2024-03-10', 2, 8], ['2024-03-11', 2, 11],
  ]);
  assert.equal(spring.rows[2].moving_average, 20 / 3);
  assert.equal(spring.rows[2].relative_change, 3 / 8);
  const fall = comparePeriods({ ...day, start: '2024-11-03', end_exclusive: '2024-11-05', observations: [
    reading('2024-11-03T01:30:00-04:00', 2), reading('2024-11-03T01:30:00-05:00', 3),
    reading('2024-11-04T04:59:59Z', 5), reading('2024-11-04T05:00:00Z', 7),
  ] });
  assert.deepEqual(fall.rows.map(r => r.value), [10, 7]);
  assert.equal(fall.repeated, 0);
});

test('duplicates compare exact instants to nanoseconds, then require explicit opt-in', () => {
  const observations = [
    reading('2024-03-09T12:00:00.000001-05:00', 1), reading('2024-03-09T17:00:00.000001000Z', 3),
    reading('2024-03-09T17:00:00.000001001Z', 5),
  ];
  rejects(() => comparePeriods({ ...day, observations }));
  const result = comparePeriods({ ...day, observations, aggregation: 'mean', duplicates: 'include' });
  assert.equal(result.repeated, 1);
  assert.equal(result.rows[0].value, 3);
  assert.deepEqual(result.warnings, ['REPEATED_INSTANTS_INCLUDED', 'MISSING_PERIODS']);
});

test('missing readings and absent periods preserve lag positions and break trailing windows', () => {
  const result = comparePeriods({ ...day, timezone: 'UTC', lag: 2, window: 2, end_exclusive: '2024-03-14',
    aggregation: 'mean', observations: [
      reading('2024-03-09T12:00:00Z', 4), reading('2024-03-09T13:00:00Z', null),
      reading('2024-03-11T12:00:00Z', 0), reading('2024-03-11T12:30:00Z', 0),
      reading('2024-03-12T12:00:00Z', 3), reading('2024-03-13T12:00:00Z', null),
    ] });
  assert.equal(result.missing, 2);
  assert.equal(result.n, 4);
  assert.deepEqual(result.rows.map(r => r.missing), [1, 0, 0, 0, 1]);
  assert.deepEqual(result.rows.map(r => r.value), [4, null, 0, 3, null]);
  assert.deepEqual(result.rows.map(r => r.previous), [null, null, 4, null, 0]);
  assert.deepEqual(result.rows.map(r => r.relative_change), [null, null, -1, null, null]);
  assert.deepEqual(result.rows.map(r => r.moving_average), [null, null, null, 1.5, null]);
  assert.deepEqual(result.warnings, ['MISSING_OBSERVATIONS', 'MISSING_PERIODS']);
});

test('year comparison skips an absent leap date and aligns months in a non-hour zone', () => {
  const daily = comparePeriods({ ...day, start: '2023-02-28', end_exclusive: '2024-03-02', lag: 'year',
    observations: ['2023-02-28', '2023-03-01', '2024-02-28', '2024-02-29', '2024-03-01']
      .map((date, i) => reading(date + 'T12:00:00Z', i + 1)) });
  assert.deepEqual(daily.rows.slice(-3).map(r => r.previous), [1, null, 2]);
  const monthly = comparePeriods({ ...day, timezone: 'Asia/Kathmandu', bucket: 'month', lag: 'year',
    start: '2023-03-01', end_exclusive: '2024-04-01', observations: [
      reading('2023-02-28T18:15:00Z', 7), reading('2024-02-29T18:15:00Z', 14),
    ] });
  assert.equal(monthly.rows.length, 13);
  assert.equal(monthly.rows.at(-1).relative_change, 1);
});

test('ratios use pooled numerators and denominators and guard zero baselines and divisors', () => {
  const result = comparePeriods({ ...day, aggregation: 'ratio_of_sums', window: 2,
    end_exclusive: '2024-03-14', observations: [
      [1, 1], [1, 9], [0, 2], [3, 4], [0, 0],
    ].map(([numerator, denominator], i) =>
      ({ at: '2024-03-' + String(i + 9).padStart(2, '0') + 'T14:00:00Z', numerator, denominator }))
      .concat([{ at: '2024-03-10T15:00:00Z', numerator: null, denominator: 8 }]) });
  assert.equal(result.rows[1].moving_average, 0.2);
  assert.equal(result.rows[1].n, 1);
  assert.equal(result.rows[1].missing, 1);
  assert.equal(result.rows[3].relative_change, null);
  assert.equal(result.rows[3].difference, 0.75);
  assert.equal(result.rows[4].value, null);
  assert.equal(result.rows[4].moving_average, null);
  assert.deepEqual(result.warnings, ['MISSING_OBSERVATIONS', 'ZERO_BASELINE', 'ZERO_DENOMINATOR']);
});

test('trailing windows preserve partial sums across calendar boundaries', () => {
  const large = 2 ** 52;
  const range = { ...day, window: 2, end_exclusive: '2024-03-11' };
  const times = ['2024-03-09T12:00:00Z', '2024-03-09T13:00:00Z', '2024-03-10T12:00:00Z'];
  // The first subtotal rounds to large. The quarter is still significant
  // when the next day cancels the large component.
  for (const inverse of [false, true]) {
    const observations = [large, 0.25, -large].map((x, i) =>
      ({ at: times[i], numerator: inverse ? 1 : x, denominator: inverse ? x : 1 }));
    const answer = comparePeriods({ ...range, aggregation: 'ratio_of_sums', observations });
    assert.equal(answer.rows[1].moving_average, inverse ? 12 : 1 / 12);
    assert.deepEqual(answer.warnings, []);
  }
  for (const aggregation of ['sum', 'mean']) {
    const divisor = aggregation === 'mean' ? 2 : 1;
    const observations = [large, 0.25, -large / divisor].map((x, i) => reading(times[i], x));
    const answer = comparePeriods({ ...range, aggregation, observations });
    assert.equal(answer.rows[1].moving_average, 0.25 / divisor / 2);
  }
});

test('period changes subtract unrounded sums, means and ratios across a gap', () => {
  const m = 2 ** 52;
  for (const [aggregation, a, b, expected] of [
    ['mean', [m, m, m + 1], [m, m + 1, m + 1], 1 / 3],
    ['mean', [m, m + 1], [m, m, m + 1], -1 / 6],
    ['sum', [m, 0.25], [m], -0.25],
    ['ratio_of_sums', [[m, 1], [0.25, 1]], [[m, 2]], -0.125],
    ['ratio_of_sums', [[m, 0.5], [0.25, 1]], [[m / 2, 0.75]], -1 / 6],
    ['ratio_of_sums', [[m, m], [0, 0.25]], [[m, m]], 0.25 / m],
    ['ratio_of_sums', [[1e-320, 1e-320]], [[4e-320, 2e-320]], 1],
  ]) {
    const observations = [a, b].flatMap((values, i) => values.map((x, j) => {
      const at = (i ? '2024-03-11' : '2024-03-09') + 'T12:00:0' + j + 'Z';
      return Array.isArray(x) ? { at, numerator: x[0], denominator: x[1] } : reading(at, x);
    }));
    const { rows } = comparePeriods({ ...day, aggregation, observations, lag: 2 });
    assert.equal(rows[2].previous, rows[0].value);
    assert.equal(rows[2].difference, expected);
    assert.equal(rows[2].relative_change, expected / rows[0].value);
  }
});

test('invalid ranges, implicit offsets, unknown zones and out-of-period data fail closed', () => {
  for (const key of [
    { timezone: 'Invalid/Zone' }, { timezone: '+02:00' }, { bucket: 'month' }, { lag: 0 },
    { start: '2024-02-30' }, { window: 367 }, { bucket: 'minute' }, { duplicates: 'ignore' },
  ]) rejects(() => comparePeriods({ ...day, ...key }));
  for (const at of [
    '2024-03-11T12:00:00', '2024-03-10T12:00:00-00:00', '2024-03-10T12:00:00+25:00',
    '2024-03-10T24:00:00Z', '2024-03-10T12:00:00.1234567890Z', '2024-02-30T12:00:00Z',
    '2024-03-09T04:59:59Z', '2024-03-12T04:00:00Z',
  ]) rejects(() => comparePeriods({ ...day, observations: [reading(at, 1)] }));
  rejects(() => comparePeriods({ ...day, start: '0001-01-01' }), 'LIMIT_EXCEEDED');
  rejects(() => comparePeriods({ ...day, aggregation: 'ratio_of_sums',
    observations: [{ at: '2024-03-10T12:00:00Z', numerator: 1, denominator: Number.MIN_VALUE }] }), 'INVALID_RESULT');
});

test('nested cancellation preserves small readings and unresolved overflow fails closed', () => {
  const large = Number.MAX_SAFE_INTEGER;
  for (const [values, expected] of [
    [[large, large, -large], large],
    [[large, 1.25, -large], 1.25],
    [[large, large, 1, 1e-320, -1, -large, -large], 1e-320],
    [[2 ** 52, 0.5, 1e-20], 2 ** 52 + 1],
  ]) {
    const observations = values.map((v, i) => reading('2024-03-09T12:00:0' + i + 'Z', v));
    assert.equal(comparePeriods({ ...day, observations }).rows[0].value, expected);
    assert.equal(comparePeriods({ ...day, observations: observations.reverse() }).rows[0].value, expected);
  }
  rejects(() => comparePeriods({ ...day, observations: [
    reading('2024-03-09T12:00:00Z', 1e-320), reading('2024-03-10T12:00:00Z', 1),
  ] }), 'INVALID_RESULT');
  rejects(() => detectAnomalies({ baseline: [0, 1e-320, 2e-320, 3e-320, 4e-320], values: [1] }),
    'INVALID_RESULT');
});

test('subnormal measurements keep their relative scale in correlations and anomaly scores', () => {
  const x = Number.MIN_VALUE;
  const result = correlate({ method: 'pearson', x: [0, x], y: [x, 0] });
  assert.ok(Math.abs(result.coefficient + 1) < 1e-14);
  const baseline = [0, x, 2 * x, 3 * x, 4 * x];
  assert.deepEqual(detectAnomalies({ baseline, values: [3 * x], threshold: 0.8 }).anomalies, []);
  rejects(() => detectAnomalies({ baseline: [0, 0, 0, x, x, x], values: [x] }), 'INVALID_RESULT');
});

test('seasonal phase follows the full baseline and a null breaks a directional run', () => {
  const baseline = [1, 10, 2, 20, 3, 30, 4, 40, 5, 50, 6];
  const values = [101, -100, null, -100, -100, -100, -100, 105];
  const result = detectAnomalies({ baseline, values, season_length: 2 });
  assert.deepEqual(result.phases, [
    { phase: 0, n: 6, median: 3.5, mad: 1.5 }, { phase: 1, n: 5, median: 30, mad: 10 },
  ]);
  assert.equal(result.assessed, 7);
  assert.equal(result.anomalies[0].phase, 1);
  assert.deepEqual(result.changes, [{ start: 3, confirmed_at: 5, direction: 'down' }]);
  assert.deepEqual(result.warnings, ['MISSING_OBSERVATIONS']);
  assert.deepEqual(detectAnomalies({ baseline, values: values.slice(0, 5), season_length: 2 }).changes, []);
});

test('seasonal deviations agree with sorting all distances for tied and skewed baselines', () => {
  function median(xs) {
    const sorted = xs.toSorted((a, b) => a - b);
    const middle = Math.floor(xs.length / 2);
    return xs.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  }
  let seed = 0x12345678;
  function sample() {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed % 21 - 10;
  }
  for (let n = 5; n <= 40; n++) {
    const ramp = Array.from({ length: n }, (_, i) => i - Math.floor(n / 2));
    const tied = ramp.map(x => Math.floor(x / 2));
    for (const baseline of [
      ramp, ramp.toReversed(), tied, tied.toReversed(), Array(n).fill(7),
      ramp.map((_, i) => i < 2 ? -100 : i), ramp.map((_, i) => i >= n - 2 ? 100 : i),
      Array.from({ length: n }, sample),
    ]) {
      const center = median(baseline);
      const mad = median(baseline.map(x => Math.abs(x - center)));
      const result = detectAnomalies({ baseline: Object.freeze(baseline), values: [1] });
      assert.deepEqual(result.phases, [{ phase: 0, n, median: center, mad }]);
    }
  }
});

test('point and shift thresholds remain independent across missing or unscorable phases', () => {
  const baseline = [0, 1, 2, 3, 4];
  const values = [6, 6, 6, 6, null, -2, -2, -2];
  const score = 4 * 0.6744897501960817;
  const points = detectAnomalies({ baseline, values, threshold: 2, shift_threshold: score });
  assert.deepEqual(points.anomalies.map(a => a.index), [0, 1, 2, 3, 5, 6, 7]);
  assert.deepEqual(points.changes, []);
  const shifts = detectAnomalies({ baseline, values, threshold: score, shift_threshold: 2 });
  assert.deepEqual(shifts.anomalies, []);
  assert.deepEqual(shifts.changes, [
    { start: 0, confirmed_at: 2, direction: 'up' }, { start: 5, confirmed_at: 7, direction: 'down' },
  ]);
  const sparse = detectAnomalies({ baseline: baseline.flatMap(x => [x, null]), values, season_length: 2 });
  assert.deepEqual([sparse.baseline_missing, sparse.missing, sparse.n, sparse.assessed], [5, 1, 7, 3]);
  assert.deepEqual(sparse.changes, []);
});

test('a half-unit seasonal median at a large offset does not create alerts or change points', () => {
  for (const sign of [-1, 1]) {
    const shift = x => sign * (2 ** 52 + x);
    const baseline = [0, 0, 0, 1, 1, 1].map(shift);
    const values = [3, 3, 3, 4].map(shift);
    const answer = detectAnomalies({ baseline, values, shift_threshold: 3.5 });
    assert.deepEqual(answer.changes, []);
    assert.deepEqual(answer.anomalies.map(a => a.index), [3]);
    assert.equal(answer.phases[0].mad, 0.5);
    assert.equal(answer.anomalies[0].score, sign * 7 * 0.6744897501960817);
  }
});

test('MAD zero uses a strict original-unit floor and sparse training suspends detection', () => {
  const flat = detectAnomalies({ baseline: [8, 8, 8, 8, 8], values: [7, 8, 9, 10], minimum_deviation: 1 });
  assert.deepEqual(flat.anomalies, [{ index: 3, phase: 0, direction: 'up', score: null }]);
  assert.deepEqual(flat.warnings, ['ZERO_MAD']);
  const sparse = detectAnomalies({ baseline: [1, null, 3, 4, 5], values: [1000, null] });
  assert.equal(sparse.n, 1);
  assert.equal(sparse.assessed, 0);
  assert.equal(sparse.baseline_missing, 1);
  assert.deepEqual(sparse.warnings, ['INSUFFICIENT_BASELINE', 'MISSING_OBSERVATIONS', 'NO_ASSESSABLE_OBSERVATIONS']);
  assert.deepEqual(sparse.anomalies, []);
  for (const option of [{ season_length: 0 }, { threshold: Infinity }, { change_window: 1 },
    { minimum_deviation: -1 }, { shift_threshold: NaN }]) {
    rejects(() => detectAnomalies({ baseline: [], values: [], ...option }));
  }
});

const amounts = {
  aggregation: 'sum', dimensions: ['agent_id', 'model_id'], scale: 2,
  before_total: '9007199254740993.01', after_total: '9007199254740992.12',
  rows: [
    { key: [null, '東京'], before: '9007199254740993.01', after: '9007199254740993.12' },
    { key: ['null', '東京'], before: '-4.2', after: '-6' },
    { key: ['', '東京'], before: '4.20', after: '5' },
  ],
};
test('multi-dimensional reconciliation preserves exact decimals and distinct null cells', () => {
  const result = explainChange(amounts);
  assert.equal(result.interpretation, 'association');
  assert.deepEqual(result.contributions.map(c => c.difference), ['0.11', '-1.80', '0.80']);
  assert.equal(result.difference, '-0.89');
  assert.equal(result.before_total, amounts.before_total);
  const counts = explainChange({ aggregation: 'count', dimensions: ['a'], before_total: '0',
    after_total: '9223372036854775807', rows: [{ key: ['__proto__'], before: '0', after: '9223372036854775807' }] });
  assert.equal(counts.difference, '9223372036854775807');
});

test('attribution rejects nonadditive inputs, partial totals, duplicate cells and implicit rounding', () => {
  for (const invalid of [
    { aggregation: 'ratio_of_sums' }, { aggregation: 'count' }, { dimensions: ['x', 'x'] },
    { before_total: '1.001' }, { after_total: 10 }, { rows: [...amounts.rows, amounts.rows[0]] },
    { dimensions: ['x'] }, { before_total: '1e4' }, { before_total: '9'.repeat(37) },
  ]) rejects(() => explainChange({ ...amounts, ...invalid }));
  rejects(() => explainChange({ ...amounts, before_total: '0' }), 'INCOMPLETE_SOURCE');
  rejects(() => explainChange({ ...amounts, rows: amounts.rows.slice(1) }), 'INCOMPLETE_SOURCE');
  const rows = Array.from({ length: 1400 }, (_, i) =>
    ({ key: [String(i), '漢'.repeat(1024)], before: '0', after: '0' }));
  rejects(() => explainChange({ ...amounts, rows }), 'LIMIT_EXCEEDED');
});

test('correlations preserve pair alignment, constant warnings and large-offset variation', () => {
  const x = [9e15, 9e15 + 1, null, 9e15 + 2, 9e15 + 3, 4];
  const y = [4e-180, 3e-180, 1, 2e-180, 1e-180, null];
  const result = correlate({ method: 'pearson', x, y });
  assert.ok(Math.abs(result.coefficient + 1) < 1e-14);
  assert.equal(result.interpretation, 'association');
  assert.equal(result.n, 4);
  assert.equal(result.missing, 2);
  assert.deepEqual(result.warnings, ['MISSING_PAIRS']);
  for (const method of ['pearson', 'spearman']) {
    const constant = correlate({ method, x: [2, 2], y: [7, 8] });
    assert.equal(constant.coefficient, null);
    assert.deepEqual(constant.warnings, ['CONSTANT_INPUT']);
    const sparse = correlate({ method, x: [2, null], y: [null, 8] });
    assert.equal(sparse.coefficient, null);
    assert.deepEqual(sparse.warnings, ['MISSING_PAIRS', 'INSUFFICIENT_PAIRS']);
  }
  rejects(() => correlate({ method: 'pearson', x, y: [] }));
});

test('unusable contrasts preserve the planned Bonferroni family and suppress inference', () => {
  const groups = [group('a', [1, null, 3]), group('b', [2, 2]), group('c', [3, 3]), group('d', [null])];
  const result = compareGroups({ design, groups });
  assert.equal(result.family_size, 6);
  assert.deepEqual(result.groups[0], { name: 'a', n: 2, missing: 1, mean: 2 });
  assert.equal(result.contrasts[0].p_adjusted, 1);
  assert.equal(result.contrasts[0].degrees_of_freedom, 1);
  assert.equal(result.contrasts[2].warning, 'INSUFFICIENT_SAMPLE');
  assert.equal(result.contrasts[2].difference, null);
  assert.equal(result.contrasts[3].warning, 'ZERO_STANDARD_ERROR');
  assert.equal(result.contrasts[3].difference, -1);
  for (const contrast of result.contrasts.filter(c => c.warning)) {
    assert.equal(contrast.p_adjusted, null);
    assert.equal(contrast.significant, null);
    assert.equal(contrast.confidence_interval, null);
  }
  assert.ok(result.warnings.includes('MISSING_OBSERVATIONS'));
  rejects(() => compareGroups({ design: 'paired', groups }));
  rejects(() => compareGroups({ design, groups: groups.slice(0, 1) }));
  rejects(() => compareGroups({ design, groups: [...groups, groups[0]] }));
  rejects(() => compareGroups({ design, groups, confidence: 1 }));
});

test('Welch means survive cancellation without losing differences at a large common offset', () => {
  const m = Number.MAX_SAFE_INTEGER;
  const groups = [group('a', [m, -m, 1]), group('b', [0, 0, 1]), group('c', [m - 1, m]), group('d', [m, m])];
  const result = compareGroups({ design, groups });
  assert.equal(result.groups[0].mean, 1 / 3);
  assert.equal(result.contrasts[0].difference, 0);
  assert.equal(result.contrasts.at(-1).difference, -0.5);
  assert.equal(result.contrasts.at(-1).standard_error, 0.5);
});

test('Welch differences retain small contributions even when both means round to one third', () => {
  const tiny = 2 ** -120;
  const groups = [group('x', [1, 0, tiny]), group('y', [1, 1, 0, 0, 0, 0])];
  const result = compareGroups({ design, groups });
  assert.equal(result.contrasts[0].difference, tiny / 3);
});

test('most extreme supported family interval agrees with the analytic Cauchy quantile', () => {
  const groups = [group('x', [0, 2]), ...Array.from({ length: 15 }, (_, i) => group(String(i), [1, 1]))];
  const result = compareGroups({ design, groups, confidence: 0.9999 });
  const critical = 1 / Math.tan(Math.PI * (1 - result.confidence) / (2 * 120));
  assert.equal(result.family_size, 120);
  const [low, high] = result.contrasts[0].confidence_interval;
  assert.ok(Math.abs(low / critical + 1) < 1e-12);
  assert.ok(Math.abs(high / critical - 1) < 1e-12);
});

test('Welch reports numeric range limits and warns on underflow instead of implying certainty', () => {
  const tiny = compareGroups({ design, groups: [group('x', [1e-315, 2e-315]), group('y', [2, 2])] });
  assert.equal(tiny.contrasts[0].warning, 'NUMERIC_RANGE');
  const rounded = compareGroups({ design, groups: [group('x', [Number.MIN_VALUE, 0, 0]), group('y', [0, 0])] });
  assert.equal(rounded.contrasts[0].warning, 'NUMERIC_RANGE');
  const values = Array.from({ length: 200 }, (_, i) => i);
  const huge = compareGroups({ design, groups: [group('x', values), group('y', values.map(x => x + 1e12))] });
  assert.equal(huge.contrasts[0].p_value, 0);
  assert.equal(huge.contrasts[0].warning, 'P_VALUE_UNDERFLOW');
});

test('statistics reject sparse, oversized, malformed and accessor-backed input without invoking getters', () => {
  const trapped = Object.defineProperty([1], '0', { get() { assert.fail('unexpected read'); } });
  const malformed = [trapped, Array(3), [NaN], [2 ** 53], ['1'], [true], [undefined], [Infinity], [7n]];
  for (const x of malformed) rejects(() => correlate({ method: 'pearson', x, y: [1] }));
  rejects(() => comparePeriods({ ...day, get observations() { assert.fail('unexpected read'); } }));
  rejects(() => comparePeriods({ ...day, sql: 'SELECT 1' }));
  rejects(() => compareGroups({ design, groups: [group('x', Array(6000).fill(2)), group('y', Array(4001).fill(3))] }),
    'LIMIT_EXCEEDED');
  rejects(() => detectAnomalies({ baseline: Array(10_001), values: [] }), 'LIMIT_EXCEEDED');
});

test('seasonal prediction uses a two-sided t cutoff and includes uncertainty in the phase mean', () => {
  const baseline = Object.freeze([1, 2, 3, 4, 5]);
  const request = { method: 'seasonal_pooled_t', baseline, point_alpha: 0.05 };
  const result = detectAnomalies({ ...request, values: [7, 8, 8, 8, null, -2] });
  assert.equal(result.method, request.method);
  assert.equal(result.degrees_of_freedom, 4);
  assert.ok(Math.abs(result.threshold - 2.7764451051977987) < 1e-12);
  assert.equal(result.pooled_sd, Math.sqrt(2.5));
  assert.deepEqual(result.phases, [{ phase: 0, n: 5, mean: 3, prediction_scale: Math.sqrt(3) }]);
  assert.deepEqual(result.anomalies.map(a => a.index), [1, 2, 3, 5]);
  assert.equal(result.anomalies.at(-1).score, -5 / Math.sqrt(3));
  assert.deepEqual(result.changes, [{ start: 0, confirmed_at: 2, direction: 'up' }]);
  assert.deepEqual(result.warnings, ['MISSING_OBSERVATIONS']);
  assert.equal(result.assessed, 5);
  const extended = detectAnomalies({ ...request, values: [7, 8, 8, 8, null, -2, 1e12] });
  assert.deepEqual(extended.phases, result.phases);
  assert.deepEqual(extended.anomalies.slice(0, -1), result.anomalies);
  assert.deepEqual(detectAnomalies({ ...request, values: [8], minimum_deviation: 5 }).anomalies, []);
});

test('pool only within-phase residuals and exclude sparse phases without shifting time', () => {
  const baseline = [1, 100, -999, 2, 102, null, 3, 104, null, 4, 106, null, 5, 108, null, 3];
  const result = detectAnomalies({
    method: 'seasonal_pooled_t', season_length: 3, baseline, values: [120, -200, 30, null, 70, -12],
  });
  assert.equal(result.point_alpha, 0.0027);
  assert.equal(result.degrees_of_freedom, 9);
  assert.ok(Math.abs(result.pooled_sd - Math.sqrt(50 / 9)) < 1e-12);
  assert.deepEqual(result.phases.map(p => [p.n, p.mean]), [[6, 3], [5, 104], [1, null]]);
  assert.ok(Math.abs(result.phases[0].prediction_scale - Math.sqrt(50 / 9 * 7 / 6)) < 1e-12);
  assert.ok(Math.abs(result.phases[1].prediction_scale - Math.sqrt(50 / 9 * 6 / 5)) < 1e-12);
  assert.equal(result.phases[2].prediction_scale, null);
  assert.deepEqual(result.anomalies.map(a => [a.index, a.phase]), [[0, 1], [2, 0], [5, 0]]);
  assert.deepEqual(result.changes, []);
  assert.deepEqual(result.warnings, ['INSUFFICIENT_BASELINE', 'MISSING_OBSERVATIONS']);
  assert.equal(result.assessed, 3);
});

test('pooled prediction distinguishes a constant history from no usable history', () => {
  const request = { method: 'seasonal_pooled_t', values: [1, 3, 5, 6, 7], minimum_deviation: 1 };
  const flat = detectAnomalies({ ...request, baseline: [2, 2, 2, 2, 2] });
  assert.equal(flat.pooled_sd, 0);
  assert.deepEqual(flat.warnings, ['ZERO_POOLED_VARIANCE']);
  assert.deepEqual(flat.anomalies.map(a => [a.index, a.score]), [[2, null], [3, null], [4, null]]);
  assert.deepEqual(flat.changes, [{ start: 2, confirmed_at: 4, direction: 'up' }]);
  const empty = detectAnomalies({ ...request, baseline: [0, 0, 0, 0] });
  assert.equal(empty.pooled_sd, null);
  assert.equal(empty.threshold, null);
  assert.equal(empty.assessed, 0);
  assert.deepEqual(empty.warnings, ['INSUFFICIENT_BASELINE', 'NO_ASSESSABLE_OBSERVATIONS']);
});

test('pooled prediction keeps small offsets and fails closed on ambiguous calibration or overflow', () => {
  const request = { method: 'seasonal_pooled_t', baseline: [0, 0, 1, 1, 1], values: [10, -10] };
  const offset = 2 ** 51;
  const shifted = detectAnomalies({ ...request, baseline: request.baseline.map(x => x + offset),
    values: request.values.map(x => x + offset) });
  assert.deepEqual(shifted.anomalies, detectAnomalies(request).anomalies);
  rejects(() => detectAnomalies({ ...request, baseline: [0, 1e-320, 2e-320, 3e-320, 4e-320] }),
    'INVALID_RESULT');
  for (const settings of [{ threshold: 3 }, { point_alpha: 0 }, { point_alpha: 0.6 },
    { point_alpha: NaN }, { method: 'other' }, { method: 'seasonal_mad', point_alpha: 0.1 }]) {
    rejects(() => detectAnomalies({ ...request, ...settings }));
  }
  const accessor = Object.defineProperty({ ...request }, 'method', { get: () => assert.fail('getter') });
  rejects(() => detectAnomalies(accessor));
});
