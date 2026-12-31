// Licensed under the Apache License, Version 2.0.

import { seasonalMad } from './anomaly-method.mjs';
import { check, date, fields, items, positive } from './contract.mjs';
import { criticalValue, studentTail } from './student.mjs';

// The operators consume small, authorized results, never arbitrary relations.
// Reject sparse arrays and accessors even when called directly from JS.
export function list(input, limit = 10_000) {
  return items(input, limit, 'LIMIT_EXCEEDED');
}

export function numeric(value) {
  check(value === null || (Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER));
  return value;
}

export function finite(number) {
  check(Number.isFinite(number), 'INVALID_RESULT');
  return number === 0 ? 0 : number;
}

// Accumulate nonoverlapping partial sums, smallest first. A single correction
// term loses the last small reading when larger errors also cancel each other.
function partials(values) {
  const parts = [];
  for (let value of values) {
    let used = 0;
    for (let part of parts) {
      if (Math.abs(value) < Math.abs(part)) [value, part] = [part, value];
      const combined = value + part;
      const error = part - (combined - value);
      if (error) parts[used++] = error;
      value = combined;
    }
    parts.length = used;
    if (value) parts.push(value);
  }
  return parts;
}

export function sum(values) {
  const parts = partials(values);
  let total = parts.pop() ?? 0;
  while (parts.length) {
    const part = parts.pop();
    const rounded = total + part;
    const error = part - (rounded - total);
    total = rounded;
    if (!error) continue;
    // At a midpoint a smaller term in the same direction breaks the tie.
    if (parts.length && Math.sign(parts.at(-1)) === Math.sign(error)) {
      const neighbor = total + 2 * error;
      if (neighbor - total === 2 * error) total = neighbor;
    }
    break;
  }
  return finite(total);
}

// Multiply each weight as a sum of powers of two. This preserves the low
// bits of each product until the two group totals have cancelled.
function scaledParts(parts, weights) {
  const terms = [];
  for (const weight of weights) {
    let n = Math.abs(weight);
    let unit = Math.sign(weight);
    while (!Number.isInteger(n)) {
      n *= 2;
      unit /= 2;
    }
    for (; n; n = Math.floor(n / 2), unit *= 2) {
      if (n % 2 === 0) continue;
      for (const part of parts) {
        const term = part * unit;
        if (term / unit !== part) return null;
        terms.push(term);
      }
    }
  }
  return terms;
}

const negate = x => -x;

// Compare a/b with c/d before rounding either quotient. Equal divisors
// need no product. For subnormal products that lose bits, divide first.
export function quotientDifference(a, b, c, d) {
  const left = sum(b);
  const right = sum(d);
  if (left === right && !sum(b.concat(d.map(negate)))) return finite(sum(a.concat(c.map(negate))) / left);
  const denominator = left * right;
  const ad = scaledParts(a, d);
  const bc = scaledParts(c, b);
  if (!ad || !bc || Math.abs(denominator) < 2 ** -1022) return finite(sum(a) / left - sum(c) / right);
  return finite(sum(ad.concat(bc.map(negate))) / denominator);
}

// Keep the residual of a nonempty sample's mean. Subtracting the mean from
// each large observation before summing can round away the correction.
export function meanParts(values) {
  const parts = partials(values);
  const mean = sum(parts) / values.length;
  const remainder = sum(parts.concat(scaledParts([mean], [-values.length]))) / values.length;
  return { mean, remainder, parts };
}

function calendar(timezone) {
  check(typeof timezone === 'string' && timezone.length <= 80 &&
    /^(UTC|[A-Za-z_]+\/[A-Za-z_0-9+/-]+)$/.test(timezone));
  let formatter;
  try {
    // Some ICU releases omit era for the ISO calendar even when requested.
    // Gregorian civil fields preserve the era at the lower year boundary.
    formatter = new Intl.DateTimeFormat('en-US-u-ca-gregory-nu-latn', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', era: 'short',
    });
  } catch {
    check(false);
  }
  const era = formatter.formatToParts(0).find(part => part.type === 'era')?.value;
  check(era);
  return ms => {
    const parts = Object.fromEntries(formatter.formatToParts(ms).map(({ type, value }) => [type, value]));
    check(parts.era === era && parts.year.length <= 4);
    return `${parts.year.padStart(4, '0')}-${parts.month}-${parts.day}`;
  };
}

function instant(at) {
  check(typeof at === 'string' && at.length <= 35);
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.(\d{1,9}))?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(at);
  check(match && date(match[1]) && !at.endsWith('-00:00'));
  const ms = Date.parse(at);
  check(Number.isFinite(ms));
  // Distinct sub-millisecond observations can share the same JS Date.
  const tail = (match[2] ?? '').padEnd(9, '0').slice(3);
  return { ms, key: ms + '/' + tail };
}

// Iterate civil labels. A day in the requested zone can have 23 or 25 hours.
const civilDay = label => Date.parse(label + 'T00:00:00Z') / 86400000;
const civilMonth = label => Number(label.slice(0, 4)) * 12 + Number(label.slice(5, 7)) - 1;

function dayLabel(index) {
  return new Date(index * 86400000).toISOString().slice(0, 10);
}

function monthLabel(index) {
  return String(Math.floor(index / 12)).padStart(4, '0') + '-' + String(index % 12 + 1).padStart(2, '0') + '-01';
}

/** Compare calendar buckets and compute trailing averages over complete windows. */
export function comparePeriods(input) {
  fields(input, ['start', 'end_exclusive', 'timezone', 'bucket', 'aggregation', 'observations'],
    ['lag', 'window', 'duplicates']);
  const { start, end_exclusive, timezone, bucket, aggregation, observations,
    lag = 1, window = 3, duplicates = 'reject' } = { ...input };
  check(date(start) && date(end_exclusive) && start < end_exclusive);
  check(bucket === 'day' || (bucket === 'month' && start.endsWith('-01') && end_exclusive.endsWith('-01')));
  check(['sum', 'mean', 'ratio_of_sums'].includes(aggregation));
  check(duplicates === 'reject' || duplicates === 'include');
  check(lag === 'year' || (positive(lag) && lag <= 10_000));
  check(positive(window) && window <= 366);
  const localDate = calendar(timezone);
  const index = bucket === 'day' ? civilDay : civilMonth;
  const label = bucket === 'day' ? dayLabel : monthLabel;
  const first = index(start);
  const count = index(end_exclusive) - first;
  check(count <= 10_000, 'LIMIT_EXCEEDED');
  const buckets = Array.from({ length: count }, () => ({ values: [], weights: [], missing: 0 }));
  const ratio = aggregation === 'ratio_of_sums';
  const keys = new Set();
  let repeated = 0;
  let missing = 0;
  for (const row of list(observations)) {
    fields(row, ratio ? ['at', 'numerator', 'denominator'] : ['at', 'value']);
    const { ms, key } = instant(row.at);
    const group = buckets[index(localDate(ms)) - first];
    check(group);
    if (keys.has(key)) {
      check(duplicates === 'include');
      repeated++;
    }
    keys.add(key);
    const value = numeric(ratio ? row.numerator : row.value);
    const weight = ratio ? numeric(row.denominator) : 1;
    if (value === null || weight === null) {
      group.missing++;
      missing++;
      continue;
    }
    group.values.push(value);
    if (ratio) group.weights.push(weight);
  }

  const warnings = new Set();
  if (missing) warnings.add('MISSING_OBSERVATIONS');
  if (repeated) warnings.add('REPEATED_INSTANTS_INCLUDED');
  const rows = [];
  const starts = [];
  const numerators = [];
  const denominators = [];
  let available = 0;
  for (const [i, group] of buckets.entries()) {
    const period = label(first + i);
    const n = group.values.length;
    const average = aggregation === 'mean' && n ? meanParts(group.values) : null;
    group.parts = average?.parts ?? partials(group.values);
    group.divisor = ratio ? partials(group.weights) : [average ? n : 1];
    const numerator = average ? average.mean + average.remainder : sum(group.parts);
    const denominator = ratio ? sum(group.divisor) : 1;
    if (!n) warnings.add('MISSING_PERIODS');
    if (n && !denominator) warnings.add('ZERO_DENOMINATOR');
    const value = n && denominator ? finite(numerator / denominator) : null;
    let offset;
    if (lag === 'year') {
      const prior = String(Number(period.slice(0, 4)) - 1).padStart(4, '0') + period.slice(4);
      offset = date(prior) ? index(prior) - first : -1;
    } else offset = i - lag;
    const previous = rows[offset]?.value ?? null;
    const difference = value === null || previous === null ? null :
      quotientDifference(group.parts, group.divisor, buckets[offset].parts, buckets[offset].divisor);
    if (difference !== null && previous === 0) warnings.add('ZERO_BASELINE');
    const relative_change = difference === null || previous === 0 ? null : finite(difference / previous);

    // Pool components before rounding. A later bucket can cancel a large
    // subtotal and expose a small term that the displayed value cannot retain.
    available = value === null ? 0 : available + 1;
    starts.push(numerators.length);
    if (average) numerators.push(average.mean, average.remainder);
    else numerators.push(...group.values);
    if (ratio) denominators.push(...group.weights);
    let moving_average = null;
    if (available >= window) {
      const from = starts.at(-window);
      const weight = ratio ? sum(denominators.slice(from)) : window;
      if (weight) moving_average = finite(sum(numerators.slice(from)) / weight);
      else warnings.add('ZERO_DENOMINATOR');
    }
    rows.push({ period, n, missing: group.missing, value, previous, difference, relative_change, moving_average });
  }
  return { version: 1, method: 'calendar_periods', start, end_exclusive, timezone, bucket, aggregation,
    lag, window, duplicates, repeated, missing, n: observations.length - missing, rows, warnings: [...warnings] };
}

function midpoint(left, right) {
  const pair = left + right;
  const center = pair / 2;
  check(center * 2 === pair, 'INVALID_RESULT');
  // Two exact readings can have a midpoint between adjacent doubles.
  const remainder = sum([left, right, -pair]) / 2;
  return { center, remainder };
}

function seasonalMedian(sample) {
  sample.sort((a, b) => a - b);
  const middle = Math.floor(sample.length / 2);
  const odd = sample.length % 2;
  const { center, remainder } = odd ? { center: sample[middle], remainder: 0 }
    : midpoint(sample[middle - 1], sample[middle]);

  // Each half is already ordered by distance when read from the center
  // outwards. Merge only as far as the middle deviation, including the
  // central zero once for an odd sample.
  let left = middle - 1;
  let right = middle;
  let previous, current;
  for (let i = 0; i <= middle; i++) {
    const a = left >= 0 ? Math.abs(sample[left] - center - remainder) : Infinity;
    const b = right < sample.length ? Math.abs(sample[right] - center - remainder) : Infinity;
    previous = current;
    if (a <= b) {
      current = a;
      left--;
    } else {
      current = b;
      right++;
    }
  }
  return { center, remainder, mad: odd ? current : midpoint(previous, current).center };
}

// Estimate a separate level for each eligible phase. Only residual variation
// within those phases contributes to the common noise estimate. Predicting
// one new reading also includes the uncertainty of its historical mean.
function pooledPrediction(samples, point_alpha, warnings) {
  const residuals = [];
  const remainders = [];
  let degrees_of_freedom = 0;
  const phases = samples.map((sample, phase) => {
    const n = sample.length;
    if (n < seasonalMad.minimum_samples) {
      warnings.add('INSUFFICIENT_BASELINE');
      return { phase, n, mean: null, prediction_scale: null };
    }
    const { mean, remainder } = meanParts(sample);
    remainders[phase] = remainder;
    for (const x of sample) residuals.push(x - mean - remainder);
    degrees_of_freedom += n - 1;
    return { phase, n, mean, prediction_scale: null };
  });
  let pooled_sd = null;
  let threshold = null;
  if (degrees_of_freedom) {
    pooled_sd = finite(Math.hypot(...residuals) / Math.sqrt(degrees_of_freedom));
    if (!pooled_sd) {
      check(residuals.every(x => x === 0), 'INVALID_RESULT');
      warnings.add('ZERO_POOLED_VARIANCE');
    }
    threshold = criticalValue(studentTail(degrees_of_freedom), point_alpha);
    for (const phase of phases) {
      if (phase.mean !== null) phase.prediction_scale = pooled_sd * Math.sqrt(1 + 1 / phase.n);
    }
  }
  return { phases, remainders, settings: { point_alpha, degrees_of_freedom, pooled_sd, threshold } };
}

function madPrediction(samples, threshold, warnings) {
  const remainders = [];
  const phases = samples.map((sample, phase) => {
    const n = sample.length;
    if (n < seasonalMad.minimum_samples) {
      warnings.add('INSUFFICIENT_BASELINE');
      return { phase, n, median: null, mad: null };
    }
    const { center, remainder, mad } = seasonalMedian(sample);
    remainders[phase] = remainder;
    if (!mad) warnings.add('ZERO_MAD');
    return { phase, n, median: center, mad };
  });
  return { phases, remainders, settings: { threshold } };
}

/** Compare a series with disjoint, fixed seasonal reference observations. */
export function detectAnomalies(input) {
  fields(input, ['baseline', 'values'], [
    'method', 'season_length', 'threshold', 'point_alpha', 'shift_threshold', 'change_window', 'minimum_deviation',
  ]);
  const { method = seasonalMad.name, season_length = 1, threshold = seasonalMad.threshold,
    point_alpha = 0.0027, shift_threshold = seasonalMad.shift_threshold,
    change_window = seasonalMad.change_window, minimum_deviation = seasonalMad.minimum_deviation } =
    Object.fromEntries(Object.getOwnPropertyNames(input).map(key => [key, input[key]]));
  const pooled = method === 'seasonal_pooled_t';
  check(pooled || method === seasonalMad.name);
  check(!Object.hasOwn(input, pooled ? 'threshold' : 'point_alpha'));
  check(Number.isFinite(point_alpha) && point_alpha >= 0.0001 && point_alpha <= 0.5);
  check(positive(season_length) && season_length <= 366);
  check(positive(change_window) && change_window >= 2 && change_window <= 366);
  check(Number.isFinite(threshold) && threshold > 0 && Number.isFinite(shift_threshold) && shift_threshold > 0);
  check(Number.isFinite(minimum_deviation) && minimum_deviation >= 0);
  const baseline = list(input.baseline);
  const samples = Array.from({ length: season_length }, () => []);
  let baseline_missing = 0;
  for (let i = 0; i < baseline.length; i++) {
    const value = numeric(baseline[i]);
    if (value === null) baseline_missing++;
    else samples[i % season_length].push(value);
  }
  const values = list(input.values);
  values.forEach(numeric);
  const warnings = new Set();
  const { phases, remainders, settings } = pooled
    ? pooledPrediction(samples, point_alpha, warnings) : madPrediction(samples, threshold, warnings);
  const anomalies = [];
  const changes = [];
  let run = 0;
  let side = null;
  let assessed = 0;
  let missing = 0;
  for (let index = 0; index < values.length; index++) {
    const value = values[index];
    const phase = (baseline.length + index) % season_length;
    const reference = phases[phase];
    const center = pooled ? reference.mean : reference.median;
    const scale = pooled ? reference.prediction_scale : reference.mad;
    if (value === null) missing++;
    if (value === null || center === null) {
      run = 0;
      continue;
    }
    assessed++;
    const delta = value - center - remainders[phase];
    const direction = delta > 0 ? 'up' : 'down';
    const factor = pooled ? 1 : 0.6744897501960817;
    const score = scale ? finite(Math.abs(delta) < 2 ** -1022
      ? delta / scale * factor : factor * delta / scale) : null;
    const eligible = Math.abs(delta) > minimum_deviation;
    if (eligible && (!scale || Math.abs(score) > settings.threshold)) anomalies.push({ index, phase, direction, score });
    run = eligible && (!scale || Math.abs(score) > shift_threshold) ? (side === direction ? run + 1 : 1) : 0;
    side = direction;
    if (run === change_window) changes.push({ start: index - run + 1, confirmed_at: index, direction });
  }
  if (missing || baseline_missing) warnings.add('MISSING_OBSERVATIONS');
  if (!assessed) warnings.add('NO_ASSESSABLE_OBSERVATIONS');
  return { version: pooled ? 1 : seasonalMad.version, method, season_length, ...settings, shift_threshold, change_window,
    minimum_deviation, phases, baseline_missing, missing, n: values.length - missing,
    assessed, anomalies, changes, warnings: [...warnings] };
}
