// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values: { reference, reverse } } = parseArgs({ options: {
  reference: { type: 'string' }, reverse: { type: 'boolean', default: false },
} });
assert.ok(reference, 'Supply --reference <path to the reference products/akidb-a directory>');
const files = [pathToFileURL(resolve(reference, 'src/trend.mjs')), new URL('../src/trend.mjs', import.meta.url)];
const hashes = files.map(file => createHash('sha256').update(readFileSync(file)).digest('hex'));
assert.notEqual(hashes[0], hashes[1], 'Expected two different trend implementations');
const arms = [];
for (const index of reverse ? [1, 0] : [0, 1]) arms[index] = (await import(files[index])).estimateSeasonalTrend;

function readings(n, seed, kind) {
  const levels = [4, 4, 4, 7, 7, 9, 9, 12];
  return Object.freeze(Array.from({ length: n }, (_, i) => {
    if (kind === 'linear') return 3 + i / 4;
    if (kind === 'repeated') return levels[i % levels.length];
    if (kind === 'weekly' && i % 17 === 0) return null;
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const phase = kind === 'weekly' ? i % 7 : 0;
    const value = 10 + (i % 13) * 0.5 + (seed / 2 ** 32 - 0.5) * 8 + phase * 0.25;
    return Math.round(value * 1000) / 1000;
  }));
}

const warmup = 8, pairs = 40;
const shapes = [
  ['daily', 128, 8], ['daily', 181, 4], ['daily', 182, 4], ['daily', 365, 2],
  ['daily', 995, 1], ['weekly', 960, 2], ['repeated', 995, 1], ['linear', 995, 1],
  ['daily', 24, 128],
];
const results = [];
for (const [index, [kind, length, batch]] of shapes.entries()) {
  const values = readings(length, 0x1001 + index, kind);
  const phases = Object.freeze(Array(kind === 'weekly' ? 7 : 1).fill(5));
  const baseline = phases.length * 5;
  const expected = await arms[0](values, baseline, phases);
  assert.ok(expected?.pairs > 0);
  async function timed(estimate) {
    const answers = new Array(batch);
    const start = process.hrtime.bigint();
    for (let i = 0; i < batch; i++) answers[i] = await estimate(values, baseline, phases);
    const ns = Number(process.hrtime.bigint() - start) / batch;
    assert.ok(ns > 0);
    for (const answer of answers) assert.deepEqual(answer, expected);
    return ns;
  }
  const samples = [];
  for (let i = -warmup; i < pairs; i++) {
    const first = (i & 1) ^ Number(reverse);
    const row = [];
    row[first] = await timed(arms[first]);
    row[1 - first] = await timed(arms[1 - first]);
    if (i >= 0) samples.push(row);
  }
  const median = sorted => (sorted[pairs / 2 - 1] + sorted[pairs / 2]) / 2;
  const ordered = fn => samples.map(fn).sort((a, b) => a - b);
  const columns = [0, 1].map(arm => ordered(row => row[arm]));
  const savings = ordered(([before, after]) => 100 * (before - after) / before);
  results.push({ kind, length, baseline, batch, observations: expected.observations, slope_pairs: expected.pairs,
    median_ns: columns.map(median), p95_ns: columns.map(ns => ns[Math.ceil(0.95 * pairs) - 1]),
    median_paired_saving_percent: median(savings), candidate_wins: savings.filter(v => v > 0).length,
    samples_ns: samples });
}
console.log(JSON.stringify({ node: process.version, arch: process.arch, platform: process.platform,
  columns: ['reference', 'candidate'], sha256: hashes, reverse, warmup, pairs, results }));
