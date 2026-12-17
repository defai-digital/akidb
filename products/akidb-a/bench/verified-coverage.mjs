// Licensed under the Apache License, Version 2.0.

import { isDeepStrictEqual } from 'node:util';
import { fixtureVersion, fixtureSha256, pairs, seed, seedSql } from './coverage-fixtures.mjs';
import { isEntry } from './entry.mjs';
import { detection, measureSalesCases } from './verified.mjs';

const command = 'node bench/verified-coverage.mjs';
const pinned = 'ea9cf4d36a8206be82a20ec0902791b643fef27b54bec1f06ac6210475681edf';
const order = pairs.flatMap(({ full, gap }, index) => index % 2 ? [gap, full] : [full, gap]);

function defect({ entry, observed, grade, answer, reads, numerical }) {
  if (observed.status !== entry.expected.status || observed.outcome !== entry.expected.outcome) return 'STATUS';
  if (!grade.correct || !answer.correct) return grade.reason ?? answer.reason ?? 'INCORRECT';
  if (reads !== entry.expected.queries) return 'OWNER_READS';
  if (grade.evidence.verified !== entry.expected.queries || grade.evidence.published !== entry.expected.queries) {
    return 'QUERY_EVIDENCE';
  }
  if (!isDeepStrictEqual(numerical.expected, numerical.published)) return 'NUMERICAL_EVIDENCE';
  const { positive, negative } = entry.expected.series.denominators;
  const counts = grade.detection;
  if (counts?.tp !== positive || counts.tn !== negative || counts.fp !== 0 || counts.fn !== 0 || counts.out_of_scope) {
    return 'DETECTION';
  }
  return null;
}

export function summarizeCoverage(trials) {
  if (trials.length !== order.length || order.some((entry, i) =>
    trials[i]?.entry !== entry || trials[i].id !== entry.id || trials[i].cohort !== entry.cohort)) {
    throw new Error('A route omitted, replaced or reordered a coverage task');
  }
  const passing = new Set();
  function cohort(name) {
    const rows = trials.filter(trial => trial.cohort === name);
    const failures = [];
    let reads = 0, query_records = 0, numerical_records = 0;
    for (const trial of rows) {
      reads += trial.reads;
      const reason = defect(trial);
      if (reason) {
        failures.push({ id: trial.id, observed: trial.observed, reason });
        continue;
      }
      passing.add(trial.entry);
      query_records += trial.grade.evidence.verified;
      numerical_records += Object.values(trial.numerical.expected).reduce((total, n) => total + n, 0);
    }
    return { tasks: rows.length, correct: rows.length - failures.length, failures, reads,
      verified: { query_records, numerical_records }, detection: detection(rows),
      samples: rows.map(({ id, stratum, elapsed_ms }) => ({ id, stratum, elapsed_ms })) };
  }
  const full = cohort('full');
  const gap = cohort('gap');
  const correct_pairs = pairs.filter(pair => passing.has(pair.full) && passing.has(pair.gap)).length;
  return { full, gap, correct_pairs };
}

export async function runCoverageReport() {
  if (fixtureSha256 !== pinned) throw new Error('The frozen day coverage fixture has changed');
  const { model, run, routes } = await measureSalesCases({
    tasks: order, sql: seedSql, command, summarize: summarizeCoverage,
  });
  return { format: 'akidb-a-day-coverage-report-v1', group: 'B4', mode: 'supplemental',
    fixture: { version: fixtureVersion, sha256: fixtureSha256, seed, pairs: pairs.length },
    model, run: { ...run, alternating_pair_order: true }, routes,
    passed: routes.sdk.correct_pairs === pairs.length && routes.mcp.correct_pairs === pairs.length };
}

if (isEntry(import.meta)) {
  const args = process.argv.slice(2);
  if (args.length) {
    const help = args.length === 1 && ['--help', '-h'].includes(args[0]);
    const output = help ? console.log : console.error;
    output(`Usage: ${command}\nCheck matched complete and missing-day series separately from the release holdout.`);
    if (!help) process.exitCode = 1;
  } else {
    const report = await runCoverageReport();
    console.log(JSON.stringify(report, null, 2));
    if (!report.passed) process.exitCode = 1;
  }
}
