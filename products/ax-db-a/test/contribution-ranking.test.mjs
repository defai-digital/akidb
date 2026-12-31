// Licensed under the Apache License, Version 2.0.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rankContributions } from '../src/contribution-ranking.mjs';

const fmt = String;
const abs = value => value < 0n ? -value : value;

function cmpKey([left], [right]) {
  if (left === right) return 0;
  if (left === null || right === null) return left === null ? 1 : -1;
  return left < right ? -1 : 1;
}

// The reference sorts all cells and sums the omitted rows independently.
function reference(parts, total, format, limit) {
  const sorted = [...parts].sort((a, b) => {
    const x = abs(a.contribution), y = abs(b.contribution);
    return x === y ? cmpKey(a.key, b.key) : x > y ? -1 : 1;
  });
  const shown = limit === undefined ? sorted : sorted.slice(0, limit);
  const share = v => (total === 0n ? null : Number(v) / Number(total) || 0);
  const out = { contributions: shown.map(p => ({
    key: p.key, difference: format(p.rounded), share: share(p.contribution),
  })) };
  if (shown.length === sorted.length) return out;
  let raw = 0n, rounded = 0n;
  for (const part of sorted.slice(shown.length)) {
    raw += part.contribution;
    rounded += part.rounded;
  }
  return { ...out, remainder: {
    omitted_groups: sorted.length - shown.length, difference: format(rounded), share: share(raw),
  } };
}


test('equal magnitudes rank actual names and nulls separately from the remainder', () => {
  const keys = ['Other', '', null, 'other'];
  const parts = keys.map((key, i) => ({ key: [key], contribution: i % 2 ? -7n : 7n, rounded: i % 2 ? -1n : 1n }));
  const expected = ['', 'Other', 'other', null].map((key, i) => ({
    key: [key], difference: i % 2 ? '1' : '-1', share: null,
  }));
  assert.deepEqual(rankContributions(parts, 0n, 0n, fmt), { contributions: expected });
  assert.deepEqual(rankContributions(parts, 0n, 0n, fmt, 2), {
    contributions: expected.slice(0, 2), remainder: { omitted_groups: 2, difference: '0', share: null },
  });
});

test('keep exact bigint sums and shares across above-2^53 cancellation', () => {
  const big = 1n << 60n;
  const parts = [
    { key: ['big+'], contribution: big + 3n, rounded: big },
    { key: ['big-'], contribution: -big - 1n, rounded: -big },
    { key: ['small+'], contribution: 5n, rounded: 1n },
    { key: ['small-'], contribution: -2n, rounded: -1n },
  ];
  const actual = rankContributions(parts, 5n, 0n, fmt, 2);
  assert.deepEqual(actual.remainder, { omitted_groups: 2, difference: '0', share: 0.6 });
  assert.equal('remainder' in rankContributions(parts, 5n, 0n, fmt, 4), false);
});

test('match the full-sort reference across seeded random cases and all supported limits', () => {
  let state = 0x5eed1234;
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const int = n => Math.floor(next() * n);
  const pick = xs => xs[int(xs.length)];
  const atoms = [null, '', 'Other', 'other', 'A', 'a', 'é', '😀'];
  for (let c = 0; c < 160; c++) {
    const zeroTotal = c % 6 === 0;
    const n = zeroTotal ? 2 * (1 + int(20)) : c % 41;
    const mags = [0n, 3n, 7n, 1n << 55n, (1n << 60n) + 3n, (1n << 70n) + 9n];
    const parts = [];
    for (let i = 0; i < n; i++) {
      const contribution = zeroTotal && i >= n / 2 ? -parts[i - n / 2].contribution
        : (next() < 0.5 ? -1n : 1n) * pick(mags);
      const rounded = contribution / 3n;
      parts.push({ key: [i < atoms.length ? atoms[i] : String(i)], contribution, rounded });
    }
    const total = parts.reduce((s, p) => s + p.contribution, 0n);
    const target = parts.reduce((s, p) => s + p.rounded, 0n);
    const before = structuredClone(parts);
    for (let k = 0; k <= 10; k++) {
      const limit = k || undefined;
      const actual = rankContributions(parts, total, target, fmt, limit);
      assert.deepEqual(actual, reference(parts, total, fmt, limit), 'case ' + c + ' limit ' + limit);
    }
    assert.deepEqual(parts, before);
    if (zeroTotal) assert.equal(total, 0n);
  }
});
