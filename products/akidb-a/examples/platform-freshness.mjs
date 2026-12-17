// Licensed under the Apache License, Version 2.0.

import { check, date, observationNs, periodOf } from '../src/contract.mjs';

// The host supplies a coverage certificate and an explicit observation
// reference for this report. Historical reports can use their original as-of.
export function preflightPlatformSources({ period, coverage, facts, retrieval, as_of, max_age_ms }) {
  const { start, end_exclusive } = periodOf(period);
  check(coverage?.timezone === 'UTC' && date(coverage.start) && date(coverage.end_exclusive) &&
    coverage.start <= start && end_exclusive <= coverage.end_exclusive, 'INVALID_SOURCE');
  check(Number.isSafeInteger(max_age_ms) && max_age_ms >= 0);
  const asOf = observationNs(as_of);
  const limit = BigInt(max_age_ms) * 1_000_000n;
  function ageOf(source) {
    const age = asOf - observationNs(source?.observed_at);
    check(age >= 0n && age <= limit, 'INVALID_SOURCE');
    return String(age);
  }
  return { as_of, max_age_ms, coverage: { start: coverage.start, end_exclusive: coverage.end_exclusive, timezone: 'UTC' },
    facts_age_ns: ageOf(facts), retrieval_age_ns: ageOf(retrieval) };
}
