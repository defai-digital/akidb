// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decomposeRatioChange } from '../src/ratio-change.mjs';

const period = (numerator, denominator) => ({ numerator, denominator });
const cell = (key, before, after) => ({ key: [key], before, after });
const zero = period('0', '0');
const changes = result => result.contributions.map(({ key, difference }) => [key[0], difference]);

test('attribute both component changes exactly with mixed scales and entered/exited cells', () => {
  // The numerator-first and denominator-first paths respectively use
  // denominators 4 and 8 for the numerator effects. Their mean is 3/16.
  const input = {
    before: period('11.20', '4.0'),
    after: period('15.700', '8'),
    rows: [
      cell('A', period('8.1', '1.50'), period('4.30', '5.00')),
      cell('B', period('3.10', '1.00'), period('5.1', '1.50')),
      cell(null, zero, period('6.300', '1.5')),
      cell('null', period('0.00', '1.50'), zero),
    ],
  };
  const value = decomposeRatioChange(input);
  assert.equal(value.difference, '-0.83750000');
  assert.equal(value.unchanged, false);
  assert.deepEqual(changes(value), [
    ['A', '-2.18359375'], ['null', '0.63046875'], [null, '0.55078125'], ['B', '0.16484375'],
  ]);
  assert.ok(Math.abs(value.contributions.reduce((sum, part) => sum + part.share, 0) - 1) < 1e-14);
  assert.ok(value.contributions.some(part => part.share < 0));
  assert.deepEqual(decomposeRatioChange({ before: input.before, after: input.after }), {
    difference: value.difference, unchanged: value.unchanged, contributions: [],
  });
});

test('round the total once and balance both signs with deterministic cell ties', () => {
  function input(denominator) {
    const before = period('0', denominator);
    const after = period('1', denominator);
    return {
      before: period('0', String(3 * Number(denominator))),
      after: period('3', String(3 * Number(denominator))),
      rows: [cell(null, before, after), cell('z', before, after), cell('a', before, after)],
    };
  }
  const positive = input('1');
  const actual = decomposeRatioChange(positive);
  assert.equal(actual.difference, '1.00000000');
  assert.deepEqual(changes(actual), [['a', '0.33333334'], ['z', '0.33333333'], [null, '0.33333333']]);
  const reversed = decomposeRatioChange({ before: positive.after, after: positive.before,
    rows: positive.rows.toReversed().map(row => ({ ...row, before: row.after, after: row.before })) });
  assert.equal(reversed.difference, '-1.00000000');
  assert.deepEqual(changes(reversed), [['a', '-0.33333334'], ['z', '-0.33333333'], [null, '-0.33333333']]);

  const excess = decomposeRatioChange(input('2'));
  assert.equal(excess.difference, '0.50000000');
  assert.deepEqual(changes(excess), [['a', '0.16666666'], ['z', '0.16666667'], [null, '0.16666667']]);
});

test('rank by unrounded magnitude and distinguish exact zero from a zero display', () => {
  const precise = decomposeRatioChange({
    before: period('0', '4'), after: period('18014398509481986.03', '4'),
    rows: [
      cell('a', period('0', '2'), period('9007199254740993.01', '2')),
      cell('b', period('0', '2'), period('9007199254740993.02', '2')),
    ],
  });
  assert.equal(precise.difference, '4503599627370496.50750000');
  assert.deepEqual(changes(precise), [
    ['b', '2251799813685248.25500000'], ['a', '2251799813685248.25250000'],
  ]);
  const subQuantum = { before: period('0', '2'), after: period('0.00000001', '2') };
  assert.deepEqual(decomposeRatioChange({ ...subQuantum,
    rows: [cell('rounded', subQuantum.before, subQuantum.after)] }), {
    difference: '0.00000000', unchanged: false,
    contributions: [{ key: ['rounded'], difference: '0.00000000', share: 1 }],
  });
  for (const [text, expected] of [['0.00000003', '0.00000002'], ['-0.00000003', '-0.00000002']]) {
    assert.equal(decomposeRatioChange({ before: subQuantum.before, after: period(text, '2') }).difference, expected);
  }
  const zeroTotal = decomposeRatioChange({
    before: period('0', '2'), after: period('0.0', '2.0'),
    rows: [
      cell('', period('0', '1'), period('-1', '1')),
      cell(null, period('0', '1'), period('1', '1')),
    ],
  });
  assert.deepEqual(zeroTotal, { difference: '0.00000000', unchanged: true,
    contributions: [
      { key: [''], difference: '-0.50000000', share: null },
      { key: [null], difference: '0.50000000', share: null },
    ] });
});

test('refuse invalid denominators, non-reconciling component sums and duplicate cells', () => {
  const totals = { before: period('1', '2'), after: period('2', '3') };
  const validCell = cell('one', totals.before, totals.after);
  for (const denominator of ['-1', '0', '0.00']) {
    assert.throws(() => decomposeRatioChange({ ...totals, after: period('0', denominator) }),
      { code: 'UNDEFINED_RATIO' });
  }
  for (const before of [period('5', '0'), period('-1', '0'), period('0', '-1')]) {
    assert.throws(() => decomposeRatioChange({ ...totals, rows: [cell('unsafe', before, zero)] }),
      { code: 'UNDEFINED_RATIO' });
  }
  for (const before of [period('2', '2'), period('1', '3'), period('2', '4')]) {
    assert.throws(() => decomposeRatioChange({ ...totals, rows: [cell('wrong', before, totals.after)] }),
      { code: 'INCOMPLETE_SOURCE' });
  }
  assert.throws(() => decomposeRatioChange({ ...totals, rows: [] }), { code: 'INCOMPLETE_SOURCE' });
  assert.throws(() => decomposeRatioChange({ ...totals, rows: [validCell, validCell] }), { code: 'INVALID_REQUEST' });
  for (const text of [1, '1e-10', 'NaN', '9'.repeat(40), '0.' + '9'.repeat(39)]) {
    assert.throws(() => decomposeRatioChange({ ...totals, before: period(text, '1') }), { code: 'INVALID_REQUEST' });
  }
  assert.equal(decomposeRatioChange({ ...totals, rows: [validCell, cell('zero', zero, zero)] }).contributions.length, 2);
});

test('nested contributions use full-population weights and allocate an inherited quantum only once', () => {
  const parent = { before: period('0', '2'), after: period('3', '2'), delta: '1.00000000' };
  const input = { before: period('0', '3'), after: period('6', '3'), rows: [
    cell('a', period('0', '1'), zero), cell('b', period('0', '1'), zero), cell('c', zero, period('3', '2')),
  ] };
  const result = decomposeRatioChange(input, 1, parent);
  assert.deepEqual(changes(result), [['a', '0.33333334']]);
  assert.equal(result.contributions[0].share, 1 / 3);
  assert.deepEqual(result.remainder, { omitted_groups: 2, difference: '0.66666666', share: 2 / 3 });
  for (const rows of [[], input.rows.slice(1)]) {
    assert.throws(() => decomposeRatioChange({ ...input, rows }, 1, parent), { code: 'INCOMPLETE_SOURCE' });
  }
  for (const delta of ['1.00000001', '0.99999999', '1', '1e0', 1]) {
    assert.throws(() => decomposeRatioChange(input, 1, { ...parent, delta }), { code: 'INVALID_RESULT' });
  }
});

test('nested ratio claims carry signed offsets and shares using the exact local total', () => {
  const input = { before: period('50', '40'), after: period('70', '20'), rows: [
    cell('a', period('0', '20'), period('60', '10')), cell('b', period('50', '20'), period('10', '10')),
  ] };
  const result = decomposeRatioChange(input, 1,
    { before: input.before, after: input.after, delta: '2.25000000' });
  assert.deepEqual(changes(result), [['a', '3.00000000']]);
  assert.equal(result.contributions[0].share, 4 / 3);
  assert.deepEqual(result.remainder, { omitted_groups: 1, difference: '-0.75000000', share: -1 / 3 });
});

test('bound aggregate cells and UTF-8 key bytes before producing any results', () => {
  const totals = { before: period('0', '1'), after: period('0', '1') };
  assert.throws(() => decomposeRatioChange({ ...totals, rows: Array(10_001).fill(cell('key', zero, zero)) }),
    { code: 'LIMIT_EXCEEDED' });
  const largeKeys = Array.from({ length: 1400 }, (_, i) =>
    cell(String(i).padStart(4, '0') + '漢'.repeat(1020), zero, zero));
  assert.throws(() => decomposeRatioChange({ ...totals, rows: largeKeys }), { code: 'LIMIT_EXCEEDED' });
});
