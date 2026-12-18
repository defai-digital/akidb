// Licensed under the Apache License, Version 2.0.

import type { RunHost, RunRequest, RunResult } from './index.mjs';

/** One bounded citation to a document chunk for a run. Offsets are UTF-8 byte offsets. */
export interface EvidenceReference {
  readonly run_id: string;
  readonly document_id: string;
  /** SHA-256 of the complete current document, as 64 lowercase hexadecimal digits. */
  readonly document_version: string;
  readonly chunk_id: string;
  readonly start_offset: number;
  readonly end_offset: number;
  /** SHA-256 of the exact byte slice, as 64 lowercase hexadecimal digits. */
  readonly content_hash: string;
}

/** Plain JSON request data from the caller. Only fact_snapshot_id and references are required. */
export interface EvidenceRequest {
  readonly fact_snapshot_id: string;
  readonly references: readonly EvidenceReference[];
  /** Only false is accepted. Requests requiring a shared cutoff are rejected. */
  readonly common_cutoff?: false;
  /**
   * Whole-millisecond deadline for verifyRunEvidence, from 1 to 60000. Defaults to 60000.
   * analyzeRunsWithEvidence rejects this field; its chart budget bounds the whole call.
   */
  readonly timeout_ms?: number;
}

/** Snapshot identity, UTC observation time and optional source version supplied by the host. */
export interface EvidenceSourceManifest {
  readonly snapshot_id: string;
  readonly observed_at: string;
  /** Positive integer source version. Defaults to 1 when omitted. */
  readonly version?: number;
}

export interface EvidenceFactsManifest extends EvidenceSourceManifest {
  readonly complete: true;
}

export interface EvidenceResolution {
  /** Reference recorded in the authorized fact snapshot, strictly equal to the requested reference. */
  readonly reference: EvidenceReference;
  /** Authorized current bytes for the complete document. */
  readonly document: Uint8Array;
}

/** Fresh authorization for this invocation. The host binds the workspace to the caller. */
export interface EvidenceGrant {
  readonly workspace_id: string;
  readonly facts: EvidenceFactsManifest;
  readonly retrieval: EvidenceSourceManifest;
  /** Attest current run membership and return the recorded reference and document bytes, or null to deny. */
  resolve(reference: EvidenceReference, signal: AbortSignal): EvidenceResolution | null | Promise<EvidenceResolution | null>;
}

export interface EvidenceHost {
  readonly signal?: AbortSignal;
  /** Resolve current permissions on every call, including repeated identical input. */
  authorize(request: EvidenceRequest, signal: AbortSignal): EvidenceGrant | null | Promise<EvidenceGrant | null>;
}

export interface EvidenceFactsObservation {
  readonly source: 'facts';
  readonly version: number;
  readonly snapshot_id: string;
  readonly observed_at: string;
  readonly complete: true;
}

export interface EvidenceRetrievalObservation {
  readonly source: 'retrieval';
  readonly version: number;
  readonly snapshot_id: string;
  readonly observed_at: string;
}

export interface EvidenceResult {
  readonly common_cutoff: false;
  /** Retrieval observation minus facts observation, in nanoseconds. */
  readonly gap_ns: string;
  readonly observations: readonly [EvidenceFactsObservation, EvidenceRetrievalObservation];
  readonly references: readonly EvidenceReference[];
}

/**
 * Validate and authorize bounded A08 run evidence without changing chart facts.
 * Rejects invalid requests, denied or revoked access, incomplete or mismatched sources,
 * tampered references, invalid ranges, changed bytes, timeouts and aborted operations
 * with an AnalysisError.
 */
export function verifyRunEvidence(input: EvidenceRequest, host: EvidenceHost): Promise<EvidenceResult>;

export interface RunEvidenceGrant extends EvidenceGrant {
  readonly facts: EvidenceFactsManifest & Readonly<{ cutoff_revision: bigint }>;
}

export interface RunEvidenceHost extends RunHost {
  /** Maximum absolute difference between observation instants, in whole milliseconds. */
  readonly max_gap_ms: number;
  authorizeEvidence(request: EvidenceRequest, signal: AbortSignal):
    RunEvidenceGrant | null | Promise<RunEvidenceGrant | null>;
}

export interface RunEvidenceResult {
  readonly chart: RunResult;
  readonly evidence: EvidenceResult;
  readonly manifest: Readonly<{
    version: 1;
    join_key: 'run_id';
    cardinality: 'one_to_many';
    fact_snapshot_id: string;
    cutoff_revision: string;
    max_gap_ms: number;
    common_cutoff: false;
    query_fingerprint: string;
    result_fingerprint: string;
  }>;
}

/** Verify run membership and references before returning either source. */
export function analyzeRunsWithEvidence(input: Readonly<{ request: RunRequest; evidence: EvidenceRequest }>,
  host: RunEvidenceHost): Promise<RunEvidenceResult>;
