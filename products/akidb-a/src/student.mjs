// Licensed under the Apache License, Version 2.0.

import { check } from './contract.mjs';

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

export function studentTail(degrees) {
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
    check(Number.isFinite(p), 'INVALID_RESULT');
    return Math.min(1, Math.max(0, p));
  };
}

export function criticalValue(tail, risk) {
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
