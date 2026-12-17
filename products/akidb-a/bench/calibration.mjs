// Licensed under the Apache License, Version 2.0.

import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { compareGroups } from '../src/statistics.mjs';

const confidence = 0.95;
const nominalAlpha = 0.05;
const upperTolerance = 0.01;
const fullTrials = 10_000;
const smokeTrials = 400;
const designs = [
  { id: 'balanced_pair', sizes: [24, 24], deviations: [1, 1], seed: 20_261_219 },
  { id: 'balanced', sizes: [24, 24, 24, 24], deviations: [1, 1, 1, 1], seed: 20_261_221 },
  { id: 'unbalanced', sizes: [12, 18, 36, 48], deviations: [1, 1, 1, 1], seed: 20_261_223 },
  { id: 'heteroskedastic', sizes: [12, 18, 36, 48], deviations: [3, 2, 1, 1.5], seed: 20_261_225 },
];

function normalGenerator(seed) {
  let state = seed;
  let spare;
  // Mulberry32, mapped into the open unit interval for Box–Muller.
  function uniform() {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return (((value ^ (value >>> 14)) >>> 0) + 0.5) / 2 ** 32;
  }
  return () => {
    if (spare !== undefined) {
      const value = spare;
      spare = undefined;
      return value;
    }
    const radius = Math.sqrt(-2 * Math.log(uniform()));
    const angle = 2 * Math.PI * uniform();
    spare = radius * Math.sin(angle);
    return radius * Math.cos(angle);
  };
}

function proportion(events, trials) {
  const z = 1.959963984540054;
  const estimate = events / trials;
  const weight = z ** 2 / trials;
  const center = (estimate + weight / 2) / (1 + weight);
  const margin = z * Math.sqrt(estimate * (1 - estimate) / trials + weight / (4 * trials)) / (1 + weight);
  return {
    events, trials, estimate,
    interval: {
      method: 'wilson', confidence,
      low: events === 0 ? 0 : center - margin,
      high: events === trials ? 1 : center + margin,
    },
  };
}

function simulate(design, shifted, trials) {
  const condition = shifted ? 'one_group_shifted' : 'global_null';
  const seed = design.seed + Number(shifted);
  const normal = normalGenerator(seed);
  const groups = design.sizes.map((n, i) => ({
    name: `g${i + 1}`, n, mean: shifted && i === 0 ? 1 : 0, standard_deviation: design.deviations[i],
  }));
  const pairs = groups.flatMap((left, i) => groups.slice(i + 1).map(right => ({
    left: left.name, right: right.name, true_difference: left.mean - right.mean, rejects: 0,
  })));
  const trueNulls = pairs.filter(pair => pair.true_difference === 0).length;
  let falseRejects = 0;
  let trueRejects = 0;
  let coverage = 0;
  for (let trial = 0; trial < trials; trial++) {
    const result = compareGroups({
      design: 'independent', confidence,
      groups: groups.map(({ name, n, mean, standard_deviation }) => ({
        name, values: Array.from({ length: n }, () => mean + standard_deviation * normal()),
      })),
    });
    if (result.method !== 'welch_t' || result.alternative !== 'two-sided' || result.adjustment !== 'bonferroni' ||
        result.family_size !== pairs.length || result.contrasts.length !== pairs.length) {
      throw new Error(`Unexpected comparison family in ${design.id}/${condition} trial ${trial + 1}`);
    }
    let anyFalseReject = false;
    let anyTrueReject = false;
    let allCover = true;
    for (const [index, contrast] of result.contrasts.entries()) {
      const pair = pairs[index];
      if (contrast.left !== pair.left || contrast.right !== pair.right || typeof contrast.significant !== 'boolean' ||
          !contrast.confidence_interval?.every(Number.isFinite) || contrast.confidence_interval.length !== 2 ||
          contrast.confidence_interval[0] > contrast.confidence_interval[1]) {
        throw new Error(`Unusable comparison ${pair.left}/${pair.right} in ${design.id}/${condition} trial ${trial + 1}`);
      }
      if (contrast.significant) {
        pair.rejects++;
        if (pair.true_difference === 0) anyFalseReject = true;
        else anyTrueReject = true;
      }
      const [low, high] = contrast.confidence_interval;
      allCover &&= low <= pair.true_difference && pair.true_difference <= high;
    }
    falseRejects += Number(anyFalseReject);
    trueRejects += Number(anyTrueReject);
    coverage += Number(allCover);
  }
  const familyWiseError = trueNulls > 0 ? proportion(falseRejects, trials) : null;
  return {
    design: design.id, condition, seed, groups, family_size: pairs.length, true_nulls: trueNulls,
    family_wise_error: familyWiseError,
    within_tolerance: trials === fullTrials && familyWiseError !== null
      ? familyWiseError.interval.high <= nominalAlpha + upperTolerance : null,
    simultaneous_interval_coverage: proportion(coverage, trials),
    family_power: shifted ? proportion(trueRejects, trials) : null,
    contrasts: pairs.map(({ rejects, ...pair }) => ({ ...pair, rejection: proportion(rejects, trials) })),
  };
}

export function runCalibration({ trials = smokeTrials } = {}) {
  if (!Number.isInteger(trials) || trials < 1 || trials > fullTrials) {
    throw new RangeError(`Trials per condition must be an integer between 1 and ${fullTrials}`);
  }
  const results = designs.flatMap(design => [simulate(design, false, trials), simulate(design, true, trials)]);
  return {
    workload: 'akidb-a-welch-bonferroni-calibration-v1',
    distribution: 'independent_normal', generator: 'mulberry32_box_muller',
    method: 'welch_t', alternative: 'two-sided', adjustment: 'bonferroni',
    nominal_alpha: nominalAlpha, upper_tolerance: upperTolerance, gate_trials: fullTrials,
    trials_per_condition: trials, total_trials: results.length * trials,
    within_tolerance: trials === fullTrials ? results.every(result => result.within_tolerance !== false) : null,
    results,
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { values } = parseArgs({ options: { full: { type: 'boolean' }, help: { type: 'boolean' } } });
  if (values.help) {
    console.log(`Usage: node bench/calibration.mjs [--full]\n\n` +
      `Reports Welch/Bonferroni error, power and simultaneous coverage for independent normal groups.\n` +
      `Default: ${smokeTrials} trials per condition. --full: ${fullTrials} trials per condition and the calibration gate.`);
  } else {
    const started = performance.now();
    const report = runCalibration({ trials: values.full ? fullTrials : smokeTrials });
    console.log(JSON.stringify({
      ...report, node: process.version, platform: process.platform, arch: process.arch,
      elapsed_ms: performance.now() - started,
    }, null, 2));
    if (report.within_tolerance === false) process.exitCode = 1;
  }
}
