// Licensed under the Apache License, Version 2.0.

import { check, fields, identifier } from './contract.mjs';
import { compareKeys, rankContributions } from './contribution-ranking.mjs';
import { list } from './series.mjs';

const outputScale = 8;
const magnitude = number => number < 0n ? -number : number;
const compare = (left, right) => left < right ? -1 : left > right ? 1 : 0;

function decimal(text) {
  // A DuckDB HUGEINT can have 39 integer digits. DECIMAL has a scale
  // up to 38. Keep the domain bounded before constructing any BigInts.
  check(typeof text === 'string' && text.length <= 79 &&
    /^-?(0|[1-9]\d{0,38})(?:\.\d{1,38})?$/.test(text));
  const [integer, fraction = ''] = text.split('.');
  return { units: BigInt(integer + fraction), scale: fraction.length };
}

function pair(input) {
  fields(input, ['numerator', 'denominator']);
  return { numerator: decimal(input.numerator), denominator: decimal(input.denominator) };
}

function roundEven(numerator, denominator) {
  const rounded = numerator / denominator;
  const twice = magnitude(numerator % denominator) * 2n;
  if (twice > denominator || (twice === denominator && rounded % 2n)) {
    return rounded + (numerator < 0n ? -1n : 1n);
  }
  return rounded;
}

function format(units) {
  const digits = String(magnitude(units)).padStart(outputScale + 1, '0');
  return (units < 0n ? '-' : '') + digits.slice(0, -outputScale) + '.' + digits.slice(-outputScale);
}

function reconcileRounded(cells, target) {
  const correction = target - cells.reduce((sum, cell) => sum + cell.rounded, 0n);
  if (!correction) return;
  const direction = correction > 0n ? 1n : -1n;
  const ordered = cells.toSorted((left, right) =>
    compare(right.residual * direction, left.residual * direction) || compareKeys(left.key[0], right.key[0]));
  // Each step uses the cell with the largest exact residual in the
  // direction of correction. No cell moves past its two adjacent quanta.
  const needed = magnitude(correction);
  check(needed <= BigInt(ordered.length), 'INVALID_RESULT');
  for (let i = 0; i < Number(needed); i++) {
    const cell = ordered[i];
    check(cell.residual * direction > 0n, 'INVALID_RESULT');
    cell.rounded += direction;
  }
}

/**
 * Decompose a ratio-of-sums change as the average of the two possible
 * numerator/denominator update orders. Only the displayed output is rounded.
 */
export function decomposeRatioChange(input, limit, parent, drillDown = false, selectLeading = false) {
  fields(input, ['before', 'after'], ['rows']);
  const before = pair(input.before);
  const after = pair(input.after);
  check(before.denominator.units > 0n && after.denominator.units > 0n, 'UNDEFINED_RATIO');
  let nScale = Math.max(before.numerator.scale, after.numerator.scale);
  let dScale = Math.max(before.denominator.scale, after.denominator.scale);
  const seen = new Set();
  let keyBudget = 4 * 1024 * 1024;
  function cellPeriod(data) {
    const values = pair(data);
    const denominator = values.denominator.units;
    check(denominator >= 0n && (denominator > 0n || values.numerator.units === 0n), 'UNDEFINED_RATIO');
    nScale = Math.max(nScale, values.numerator.scale);
    dScale = Math.max(dScale, values.denominator.scale);
    return values;
  }
  let parentPeriod;
  if (parent !== undefined) {
    fields(parent, ['before', 'after', 'delta']);
    parentPeriod = { before: cellPeriod(parent.before), after: cellPeriod(parent.after) };
  }
  const cells = Object.hasOwn(input, 'rows') ? list(input.rows).map(row => {
    fields(row, ['key', 'before', 'after']);
    const key = list(row.key, 1);
    const [value] = key;
    check(key.length === 1 && (value === null || value === '' || identifier(value)) && !seen.has(value));
    keyBudget -= Buffer.byteLength(JSON.stringify(key));
    check(keyBudget >= 0, 'LIMIT_EXCEEDED');
    seen.add(value);
    return { key, before: cellPeriod(row.before), after: cellPeriod(row.after) };
  }) : undefined;

  const align = (value, scale) => value.units * 10n ** BigInt(scale - value.scale);
  const n0 = align(before.numerator, nScale);
  const n1 = align(after.numerator, nScale);
  const d0 = align(before.denominator, dScale);
  const d1 = align(after.denominator, dScale);
  const total = 2n * (n1 * d0 - n0 * d1);
  // N and D were aligned separately. Convert their scale difference and
  // the eight display digits into one common rational for all cells.
  const factor = 10n ** BigInt(dScale + outputScale);
  const divisor = 2n * d0 * d1 * 10n ** BigInt(nScale);
  let target = roundEven(total * factor, divisor);
  let unrounded = total;
  let parentTotals;
  if (parentPeriod) {
    // Children partition an already published contribution. Preserve the
    // original global weights and the display quantum allocated to the parent.
    check(cells?.length, 'INCOMPLETE_SOURCE');
    parentTotals = {
      beforeN: align(parentPeriod.before.numerator, nScale),
      afterN: align(parentPeriod.after.numerator, nScale),
      beforeD: align(parentPeriod.before.denominator, dScale),
      afterD: align(parentPeriod.after.denominator, dScale),
    };
    unrounded = (parentTotals.afterN - parentTotals.beforeN) * (d0 + d1) -
      (parentTotals.afterD - parentTotals.beforeD) * (n0 + n1);
    check(typeof parent.delta === 'string' && parent.delta.length <= 96 &&
      /^-?(0|[1-9]\d*)\.\d{8}$/.test(parent.delta), 'INVALID_RESULT');
    target = BigInt(parent.delta.replace('.', ''));
    check(magnitude(unrounded * factor - target * divisor) < divisor, 'INVALID_RESULT');
  }
  const output = { difference: format(target), unchanged: unrounded === 0n, contributions: [] };
  if (!cells) return output;

  let beforeN = 0n;
  let afterN = 0n;
  let beforeD = 0n;
  let afterD = 0n;
  const parts = cells.map(cell => {
    const leftN = align(cell.before.numerator, nScale);
    const rightN = align(cell.after.numerator, nScale);
    const leftD = align(cell.before.denominator, dScale);
    const rightD = align(cell.after.denominator, dScale);
    beforeN += leftN;
    afterN += rightN;
    beforeD += leftD;
    afterD += rightD;
    const contribution = (rightN - leftN) * (d0 + d1) - (rightD - leftD) * (n0 + n1);
    const scaled = contribution * factor;
    const rounded = roundEven(scaled, divisor);
    return { key: cell.key, contribution, rounded, residual: scaled - rounded * divisor };
  });
  const complete = parentTotals
    ? beforeN === parentTotals.beforeN && afterN === parentTotals.afterN &&
      beforeD === parentTotals.beforeD && afterD === parentTotals.afterD
    : beforeN === n0 && afterN === n1 && beforeD === d0 && afterD === d1;
  check(complete, 'INCOMPLETE_SOURCE');

  reconcileRounded(parts, target);
  return { ...output, ...rankContributions(parts, unrounded, target, format, limit, drillDown,
    selectLeading ? part => ({ numerator: magnitude(part.contribution) * factor, denominator: divisor }) : undefined) };
}
