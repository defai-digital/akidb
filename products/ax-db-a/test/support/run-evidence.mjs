// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { host as runHost, request as runRequest, table } from './runs.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const cutoff = 9_007_199_254_740_993n;
export const snapshot = Object.freeze({ id: 'fixture-facts', cutoff_revision: cutoff,
  complete: true, observed_at: '2026-12-01T01:00:00Z' });
export const retrieval = Object.freeze({ snapshot_id: 'fixture-retrieval', observed_at: '2026-12-01T01:00:05Z' });
export const maxGapMs = 5_000;
export const request = { ...runRequest, rollup: true };
export const expectedRows = [
  { model_id: 'A', grouping_id: '0', success_rate: '1.00000000', run_count: '1' },
  { model_id: 'B', grouping_id: '0', success_rate: '0.00000000', run_count: '1' },
  { model_id: null, grouping_id: '1', success_rate: '0.50000000', run_count: '2' },
];

// The rows intentionally resemble an exported run history. Source labels
// describe fixture inputs only. No live transaction store or retrieval server
// supplies these records.
export const seed = table + `
INSERT INTO agent_runs VALUES
  ('cedar','run-end',${cutoff - 1n},'ops','old','2026-11-02','failed'),
  ('cedar','run-end',${cutoff},'ops','A','2026-11-30 23:59:59.999999','succeeded'),
  ('cedar','run-end',${cutoff},'ops','A','2026-11-30 23:59:59.999999','succeeded'),
  ('cedar','run-end',${cutoff + 1n},'ops','unpublished','2026-12-01','failed'),
  ('cedar','run-start',${cutoff},'ops','B','2026-11-01','failed'),
  ('cedar','run-withdrawn',${cutoff - 1n},'ops','X','2026-11-02','succeeded'),
  ('cedar','run-withdrawn',${cutoff},'ops','X',NULL,'running'),
  ('cedar','run-moved',${cutoff - 1n},'ops','X','2026-11-02','succeeded'),
  ('cedar','run-moved',${cutoff},'ops','X','2026-12-01','failed'),
  ('cedar','run-before',${cutoff},'ops','X','2026-10-31 23:59:59.999999','succeeded'),
  ('cedar','run-future',${cutoff + 1n},'ops','X','2026-11-02','succeeded'),
  ('cedar','run-noncanonical',${cutoff},'ops','X','2026-11-02','SUCCEEDED'),
  ('CEDAR','run-foreign',${cutoff},'ops','foreign','2026-11-02','succeeded'),
  ('CEDAR','run-end',${cutoff},'ops','foreign','2026-11-02','failed');
`;

export const nonmembers = Object.freeze(['absent', 'run-withdrawn', 'run-moved', 'run-before',
  'run-future', 'run-noncanonical', 'run-foreign', 'RUN-END']);
export const passages = Object.freeze(['Démarrage sûr 📘', '証拠の範囲']);
export const document = Buffer.from(`Private document αβ\n${passages[0]}\n${passages[1]}\nUnpublished footer`, 'utf8');
const documentVersion = digest(document);

function recordedReference(run_id, index) {
  const bytes = Buffer.from(passages[index]);
  const start_offset = document.indexOf(bytes);
  assert.ok(start_offset >= 0);
  const end_offset = start_offset + bytes.length;
  return Object.freeze({ run_id, document_id: 'fixture-runbook', document_version: documentVersion,
    chunk_id: `chunk-${index + 1}`, start_offset, end_offset, content_hash: digest(bytes) });
}

// A citation can exist without its run qualifying for the chart's current
// period or cutoff. The fake retrieval grant has records for both cases so
// tests detect an SDK that trusts a citation as proof of chart membership.
const key = ({ run_id, document_id, chunk_id }) => JSON.stringify([run_id, document_id, chunk_id]);
const recorded = new Map(['run-end', 'run-start', ...nonmembers].flatMap(run =>
  passages.map((_, i) => recordedReference(run, i))).map(ref => [key(ref), ref]));

export function reference(run = 'run-end', index = 0) {
  return { ...recorded.get(key({ run_id: run, document_id: 'fixture-runbook', chunk_id: `chunk-${index + 1}` })) };
}

export function input(references = [reference(), reference('run-end', 1)]) {
  return { request: structuredClone(request), evidence: { fact_snapshot_id: snapshot.id, references } };
}

export function makeHost(read, options = {}) {
  const calls = { chart: [], evidence: [], reads: [], resolutions: [] };
  const initial = runHost((sql, bindings, signal) => {
    calls.reads.push({ sql, bindings });
    return read(sql, bindings, signal);
  }, { snapshot, ...options.chart });
  const host = {
    max_gap_ms: maxGapMs,
    authorize(plan, signal, operation) {
      calls.chart.push({ plan, operation });
      return options.authorize ? options.authorize(plan, signal, operation) : initial.authorize(plan, signal, operation);
    },
    authorizeEvidence(request, signal) {
      calls.evidence.push(request);
      if (options.authorizeEvidence) return options.authorizeEvidence(request, signal);
      return {
        workspace_id: 'cedar',
        facts: { snapshot_id: snapshot.id, observed_at: snapshot.observed_at,
          complete: snapshot.complete, cutoff_revision: snapshot.cutoff_revision },
        retrieval,
        ...options.evidence,
        resolve(ref, resolveSignal) {
          calls.resolutions.push(ref);
          const stored = recorded.get(key(ref));
          return options.resolve ? options.resolve(ref, resolveSignal, stored)
            : stored ? { reference: stored, document } : null;
        },
      };
    },
  };
  return { host, calls };
}
