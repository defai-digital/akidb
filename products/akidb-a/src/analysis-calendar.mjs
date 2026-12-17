// Licensed under the Apache License, Version 2.0.

import { check, date } from './contract.mjs';

export const maxAnomalyBuckets = 1_000;
const dayMs = 86_400_000;
const monthNumber = day => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7));

export function bucketDistance(start, end, bucket) {
  return bucket === 'day' ? (Date.parse(end) - Date.parse(start)) / dayMs
    : monthNumber(end) - monthNumber(start);
}

export function bucketStart(day, bucket) {
  return date(day) && (bucket === 'day' || day.endsWith('-01'));
}

/** Enumerate an already validated, bounded calendar window in UTC. */
export function anomalyBucketStarts(window, bucket) {
  check((bucket === 'day' || bucket === 'month') && bucketStart(window.start, bucket) &&
    bucketStart(window.end_exclusive, bucket) && window.start < window.end_exclusive);
  const count = bucketDistance(window.start, window.end_exclusive, bucket);
  check(count <= maxAnomalyBuckets, 'LIMIT_EXCEEDED');
  const cursor = new Date(window.start + 'T00:00:00Z');
  return Array.from({ length: count }, () => {
    const start = cursor.toISOString().slice(0, 10);
    if (bucket === 'day') cursor.setUTCDate(cursor.getUTCDate() + 1);
    else cursor.setUTCMonth(cursor.getUTCMonth() + 1);
    return start;
  });
}
