// Licensed under the Apache License, Version 2.0.

import { check } from './contract.mjs';

const valid = condition => check(condition, 'INVALID_RESULT');
const safeUnits = BigInt(Number.MAX_SAFE_INTEGER);

export function toObservation(text, values) {
  valid(typeof text === 'string' && text.length <= 79 &&
    /^-?(0|[1-9]\d{0,38})(?:\.\d{1,38})?$/.test(text));
  const [integer, fraction = ''] = text.split('.');
  const units = BigInt(integer + fraction);
  if (units < -safeUnits || units > safeUnits) return null;
  const value = Number(text);
  // Even within the integer bound, conversion can change a fractional
  // value when the adjacent doubles are farther apart than its quantum.
  if (!Number.isFinite(value) || BigInt(value.toFixed(fraction.length).replace('.', '')) !== units) return null;

  const trimmed = fraction.replace(/0+$/, '');
  const exact = units === 0n ? '0' : trimmed ? integer + '.' + trimmed : integer;
  // A round trip at each input's own scale can still conceal a collision
  // when two observed decimals use different numbers of fractional digits.
  if (values.has(value) && values.get(value) !== exact) return null;
  values.set(value, exact);
  return value === 0 ? 0 : value;
}
