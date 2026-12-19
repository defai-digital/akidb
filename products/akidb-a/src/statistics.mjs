// Licensed under the Apache License, Version 2.0.

import { check, fields, identifier } from './contract.mjs';
import { rankContributions } from './contribution-ranking.mjs';
import { finite, list, meanParts, numeric, quotientDifference, sum } from './series.mjs';

export { comparePeriods, detectAnomalies } from './series.mjs';

// Retain the declared decimal scale when reconciling large integer counts
// or monetary amounts. No binary floating point enters the decomposition.
function parseAmount(value, scale, count) {
  check(typeof value === 'string' && value.length <= 41);
  const match = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?$/.exec(value);
  check(match && (!count || !match[1]) && (match[3]?.length ?? 0) <= scale);
  const units = BigInt(match[1] + match[2] + (match[3] ?? '').padEnd(scale, '0'));
  check(units > -(10n ** 38n) && units < 10n ** 38n);
  return units;
}

function formatAmount(units, scale) {
  if (!scale) return String(units);
  const digits = String(units < 0n ? -units : units).padStart(scale + 1, '0');
  return (units < 0n ? '-' : '') + digits.slice(0, -scale) + '.' + digits.slice(-scale);
}

/** Reconcile the change in a count or sum over complete, disjoint dimension cells. */
export function explainChange(input) {
  return additiveChange(input);
}

// The diagnosis planner needs only the largest reconciled cells. Keep
// integer units through ranking so omitted amounts never need formatting.
export function additiveChange(input, limit, selectLeading = false) {
  fields(input, ['aggregation', 'dimensions', 'rows', 'before_total', 'after_total'], ['scale']);
  const { aggregation, scale = 0 } = { ...input };
  check(aggregation === 'count' || aggregation === 'sum');
  check(Number.isSafeInteger(scale) && scale >= 0 && scale <= 38 && (!scale || aggregation === 'sum'));
  const dimensions = list(input.dimensions, 8);
  check(dimensions.length && dimensions.every(identifier) && new Set(dimensions).size === dimensions.length);
  if (limit !== undefined) check(dimensions.length === 1);
  const parse = text => parseAmount(text, scale, aggregation === 'count');
  const render = value => formatAmount(value, scale);
  const before = parse(input.before_total);
  const after = parse(input.after_total);
  const cells = new Set();
  let keyBudget = 4 * 1024 * 1024;
  let left = 0n;
  let right = 0n;
  const contributions = list(input.rows).map(row => {
    fields(row, ['key', 'before', 'after']);
    const key = list(row.key, 8);
    check(key.length === dimensions.length && key.every(x => x === null || x === '' || identifier(x)));
    const tuple = JSON.stringify(key);
    keyBudget -= Buffer.byteLength(tuple);
    check(keyBudget >= 0, 'LIMIT_EXCEEDED');
    check(!cells.has(tuple));
    cells.add(tuple);
    const a = parse(row.before);
    const b = parse(row.after);
    left += a;
    right += b;
    if (limit !== undefined) return { key, contribution: b - a, rounded: b - a };
    return { key, before: render(a), after: render(b), difference: render(b - a) };
  });
  check(left === before && right === after, 'INCOMPLETE_SOURCE');
  const ranked = limit === undefined ? { contributions }
    : rankContributions(contributions, after - before, after - before, render, limit, false,
      selectLeading ? part => ({ numerator: part.contribution < 0n ? -part.contribution : part.contribution,
        denominator: 1n }) : undefined);
  return { version: 1, method: 'additive_difference', interpretation: 'association', aggregation, scale,
    dimensions, before_total: render(before), after_total: render(after), difference: render(after - before),
    n: contributions.length, ...ranked, warnings: contributions.length ? [] : ['NO_CELLS'] };
}

function ranks(values) {
  const indices = values.map((_, index) => index).sort((a, b) => values[a] - values[b]);
  const result = [];
  for (let i = 0; i < indices.length;) {
    let next = i + 1;
    while (next < indices.length && values[indices[i]] === values[indices[next]]) next++;
    const midrank = (i + 1 + next) / 2;
    while (i < next) result[indices[i++]] = midrank;
  }
  return result;
}

// A second centering step preserves variation near a large common offset.
function centered(values) {
  const { mean, remainder, parts } = meanParts(values);
  return { mean, remainder, parts, deviations: values.map(x => x - mean - remainder) };
}

function standardized(values) {
  // Rescale tiny samples by a power of two before averaging. Otherwise the
  // midpoint of [0, Number.MIN_VALUE] rounds to the first observation.
  const tiny = Math.max(...values.map(Math.abs)) < 2 ** -500;
  const { deviations } = centered(tiny ? values.map(x => x * 2 ** 512) : values);
  const max = Math.max(...deviations.map(Math.abs));
  if (!max) return null;
  const relative = deviations.map(x => x / max);
  const norm = Math.hypot(...relative);
  return relative.map(x => x / norm);
}

/** Pairwise-complete descriptive correlation. Spearman uses average ranks for ties. */
export function correlate(input) {
  fields(input, ['method', 'x', 'y']);
  const { method } = input;
  check(method === 'pearson' || method === 'spearman');
  const x = list(input.x).map(numeric);
  const y = list(input.y).map(numeric);
  check(x.length === y.length);
  const a = [];
  const b = [];
  for (let i = 0; i < x.length; i++) {
    if (x[i] === null || y[i] === null) continue;
    a.push(x[i]);
    b.push(y[i]);
  }
  const missing = x.length - a.length;
  const warnings = missing ? ['MISSING_PAIRS'] : [];
  let coefficient = null;
  if (a.length < 2) warnings.push('INSUFFICIENT_PAIRS');
  else {
    const left = standardized(method === 'spearman' ? ranks(a) : a);
    const right = standardized(method === 'spearman' ? ranks(b) : b);
    if (left && right) {
      coefficient = Math.max(-1, Math.min(1, sum(left.map((v, i) => v * right[i]))));
    } else warnings.push('CONSTANT_INPUT');
  }
  return { version: 1, method, interpretation: 'association', n: a.length, missing, coefficient, warnings };
}

// log B(a, 1/2). Shift small arguments by the beta recurrence, then take
// the difference of the Stirling expansions using log1p to avoid cancellation.
function logBetaHalf(a) {
  function correction(x) {
    const y = 1 / (x * x);
    return (1 / 12 + y * (-1 / 360 + y * (1 / 1260 + y * (-1 / 1680 + y / 1188)))) / x;
  }
  let shift = 0;
  while (a < 16) {
    shift += Math.log1p(0.5 / a);
    a++;
  }
  return shift + 0.5 * Math.log(Math.PI / a) - a * Math.log1p(0.5 / a) + 0.5 +
    correction(a) - correction(a + 0.5);
}

// DLMF 8.17.22, continued fraction for the incomplete beta. Evaluate
// the smaller tail directly and stop rather than return an unconverged value.
function betaFraction(a, b, x) {
  const nonzero = n => Math.abs(n) < 1e-200 ? (n < 0 ? -1e-200 : 1e-200) : n;
  let c = 1;
  let d = 1 / nonzero(1 - (a + b) * x / (a + 1));
  let result = d;
  function step(coefficient) {
    c = nonzero(1 + coefficient / c);
    d = 1 / nonzero(1 + coefficient * d);
    result *= c * d;
    return c * d;
  }
  for (let m = 1; m <= 256; m++) {
    const k = a + 2 * m;
    step(m * (b - m) * x / ((k - 1) * k));
    const ratio = step(-(a + m) * (a + b + m) * x / (k * (k + 1)));
    if (Math.abs(1 - ratio) <= 8 * Number.EPSILON) return result;
  }
  check(false, 'INVALID_RESULT');
}

function studentTail(degrees) {
  const a = degrees / 2;
  const logBeta = logBetaHalf(a);
  // P(|T| >= t) = I_x(a, 1/2) with x = 1 / (1 + t² / degrees).
  return t => {
    const z = Math.abs(t) / Math.sqrt(degrees);
    if (!z) return 1;
    const square = z * z;
    const x = 1 / (1 + square);
    const log = square === Infinity ? 2 * Math.log(z) : Math.log1p(square);
    const factor = Math.exp(Math.log(z) - (a + 0.5) * log - logBeta);
    const p = x < (a + 1) / (a + 2.5)
      ? factor * betaFraction(a, 0.5, x) / a
      : 1 - 2 * factor * betaFraction(0.5, a, square / (1 + square));
    return Math.min(1, Math.max(0, finite(p)));
  };
}

function criticalValue(tail, risk) {
  let low = 0;
  let high = 1;
  // The most extreme supported tail (0.0001 / 120, df >= 1) fits below 2^20.
  while (high < 2 ** 20 && tail(high) > risk) high *= 2;
  check(tail(high) <= risk, 'INVALID_RESULT');
  for (let i = 0; i < 54; i++) {
    const mid = (low + high) / 2;
    if (tail(mid) > risk) low = mid;
    else high = mid;
  }
  return high;
}

function contrast(a, b, family, alpha) {
  const difference = a.n && b.n ? quotientDifference(a.parts, [a.n], b.parts, [b.n]) : null;
  const unavailable = warning => ({
    left: a.name, right: b.name, difference, standard_error: null, degrees_of_freedom: null,
    p_value: null, p_adjusted: null, confidence_interval: null, significant: null, warning,
  });
  if (a.n < 2 || b.n < 2) return unavailable('INSUFFICIENT_SAMPLE');
  const se = Math.hypot(a.se, b.se);
  if (!se) return unavailable(a.underflow || b.underflow ? 'NUMERIC_RANGE' : 'ZERO_STANDARD_ERROR');
  if (se < 2 ** -1022) return unavailable('NUMERIC_RANGE');
  const statistic = difference / se;
  if (!Number.isFinite(statistic)) return unavailable('NUMERIC_RANGE');
  const degrees = Math.max(1, 1 / ((a.se / se) ** 4 / (a.n - 1) + (b.se / se) ** 4 / (b.n - 1)));
  return { left: a.name, right: b.name, ...welchInference(difference, se, degrees, family, alpha) };
}

// The session verifier repeats this calculation from the reported effect,
// uncertainty and family size before publishing an interval or a decision.
export function welchInference(difference, se, degrees, family, alpha) {
  const statistic = difference / se;
  check(Number.isFinite(statistic), 'INVALID_RESULT');
  const tail = studentTail(degrees);
  const p_value = tail(statistic);
  const p_adjusted = Math.min(1, family * p_value);
  const margin = criticalValue(tail, alpha / family) * se;
  return {
    difference, standard_error: se, degrees_of_freedom: degrees,
    p_value, p_adjusted, confidence_interval: [finite(difference - margin), finite(difference + margin)],
    significant: p_adjusted <= alpha, warning: p_value === 0 ? 'P_VALUE_UNDERFLOW' : null,
  };
}

/** Compare independent group means with two-sided Welch tests and simultaneous intervals. */
export function compareGroups(input) {
  fields(input, ['design', 'groups'], ['confidence']);
  const { confidence = 0.95 } = { ...input };
  check(input.design === 'independent');
  check(Number.isFinite(confidence) && confidence >= 0.5 && confidence <= 0.9999);
  const warnings = new Set();
  const names = new Set();
  let remaining = 10_000;
  const groups = list(input.groups, 16).map(group => {
    fields(group, ['name', 'values']);
    const { name } = group;
    check(identifier(name) && !names.has(name));
    names.add(name);
    const values = list(group.values, remaining).map(numeric).filter(x => x !== null);
    remaining -= group.values.length;
    const n = values.length;
    const missing = group.values.length - n;
    if (missing) warnings.add('MISSING_OBSERVATIONS');
    if (!n) return { name, n, missing, mean: null };
    const { mean, remainder, parts, deviations } = centered(values);
    const norm = Math.hypot(...deviations);
    const se = n > 1 ? norm / Math.sqrt(n * (n - 1)) : null;
    return { name, n, missing, mean, remainder, parts, se, underflow: se === 0 && norm > 0 };
  });
  check(groups.length >= 2);
  // Count every planned comparison even if one sample proves unusable.
  const family_size = groups.length * (groups.length - 1) / 2;
  const contrasts = [];
  for (let i = 0; i < groups.length; i++) {
    for (let j = i + 1; j < groups.length; j++) {
      const result = contrast(groups[i], groups[j], family_size, 1 - confidence);
      if (result.warning) warnings.add(result.warning);
      contrasts.push(result);
    }
  }
  return {
    version: 1, method: 'welch_t', alternative: 'two-sided', confidence, adjustment: 'bonferroni', family_size,
    assumptions: ['independent_samples', 'approximately_normal_group_means', 'ignorable_missingness'],
    groups: groups.map(({ name, n, missing, mean, remainder }) =>
      ({ name, n, missing, mean: n ? finite(mean + remainder) : null })),
    contrasts, warnings: [...warnings],
  };
}
