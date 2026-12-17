// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

// Both inputs are trusted local SDK checkouts. Keep imports and correctness
// checks outside the timer, and use a fresh process to reverse the first arm.
const { values: { reference, reverse } } = parseArgs({ options: {
  reference: { type: 'string' }, reverse: { type: 'boolean', default: false },
} });
assert.ok(reference, 'Supply --reference <path to the reference products/akidb-a directory>');
const files = [pathToFileURL(resolve(reference, 'src/series.mjs')), new URL('../src/series.mjs', import.meta.url)];
const hashes = files.map(file => createHash('sha256').update(readFileSync(file)).digest('hex'));
assert.notEqual(hashes[0], hashes[1], 'Expected two different series implementations');
const arms = [];
for (const index of reverse ? [1, 0] : [0, 1]) arms[index] = (await import(files[index])).detectAnomalies;

function readings(n, seed, assessment) {
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  }
  const values = Array.from({ length: n }, (_, i) => {
    const value = 9 + (i % 11) * 0.25 + random() * 5.5;
    return i % 37 === 0 ? null : Math.round(value * 1000) / 1000 + 0.0005;
  });
  if (assessment) {
    for (const [fraction, length] of [[0.41, 5], [0.78, 3]]) {
      const first = Math.floor(n * fraction);
      for (let j = 0; j < length; j++) values[first + j] = 240 + j * 17.3 + random() * 19.75 + 0.0005;
    }
  }
  return Object.freeze(values);
}

const warmup = 30, pairs = 100;
const shapes = [[84, 48, 7, 48], [1820, 5460, 7, 2], [9300, 9300, 31, 1]];
const results = shapes.map(([history, assessment, season_length, batch], index) => {
  const input = Object.freeze({ baseline: readings(history, 101 + index * 997, false),
    values: readings(assessment, 211 + index * 997, true), season_length });
  const expected = arms[0](input);
  assert.deepEqual(arms[1](input), expected);
  function timed(detect) {
    let assessed = 0;
    const start = process.hrtime.bigint();
    for (let i = 0; i < batch; i++) assessed += detect(input).assessed;
    const ns = Number(process.hrtime.bigint() - start);
    assert.equal(assessed, batch * expected.assessed);
    return ns / batch;
  }
  const samples = [];
  for (let i = -warmup; i < pairs; i++) {
    const first = (i & 1) ^ Number(reverse);
    const row = [];
    row[first] = timed(arms[first]);
    row[1 - first] = timed(arms[1 - first]);
    if (i >= 0) samples.push(row);
  }
  const sorted = fn => samples.map(fn).sort((a, b) => a - b);
  const savings = sorted(([a, b]) => 100 * (a - b) / a);
  const middle = Math.floor(pairs / 2);
  return { history, assessment, season_length, batch, assessed: expected.assessed,
    median_paired_saving_percent: (savings[middle - 1] + savings[middle]) / 2,
    candidate_wins: savings.filter(value => value > 0).length,
    p95_ns: arms.map((_, arm) => sorted(row => row[arm])[Math.ceil(0.95 * pairs) - 1]),
    samples_ns: samples };
});

console.log(JSON.stringify({ node: process.version, arch: process.arch, platform: process.platform,
  columns: ['reference', 'candidate'], sha256: hashes, reverse, warmup, pairs, results }));
