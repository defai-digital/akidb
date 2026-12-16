// Licensed under the Apache License, Version 2.0.

import type { AnalysisResult, DatasetGrant, MetricDefinition, MetricReference } from '../catalog.mjs';
import type { EvidenceReference } from '../evidence.mjs';

export interface SessionBudget {
  readonly max_queries: number;
  readonly timeout_ms: number;
  readonly max_depth: number;
  readonly top_k: number;
  readonly max_candidate_dimensions: number;
}

type Period = Readonly<{ start: string; end_exclusive: string; timezone: 'UTC' }>;
type InputPeriod = Omit<Period, 'timezone'> & Partial<Pick<Period, 'timezone'>>;

export interface AnalysisGoalRequest {
  readonly goal: 'diagnose_change';
  readonly dataset: string;
  readonly metric: string;
  readonly period: InputPeriod;
  readonly baseline_period?: InputPeriod;
  readonly allowed_dimensions: readonly string[];
  readonly budget?: Readonly<Partial<SessionBudget>>;
  readonly include_document_evidence?: boolean;
}

export interface AnomalyGoalRequest extends Pick<AnalysisGoalRequest, 'dataset' | 'metric' | 'period' | 'budget'> {
  readonly goal: 'discover_anomaly';
  readonly baseline_period: InputPeriod;
  readonly time_dimension: string;
  readonly season_length?: number;
}

export type AnomalyBucket = 'day' | 'month';
export const maxAnomalyBuckets: 1000;

export interface AnalysisSessionGrant extends Pick<DatasetGrant, 'dataset' | 'metrics' | 'dimensions' | 'snapshot'> {
  /** A catalog grant can also carry per-query row and byte limits for the executor. */
  readonly budget?: Readonly<Partial<SessionBudget & Pick<DatasetGrant['budget'], 'max_rows' | 'max_bytes'>>>;
  readonly allow_document_evidence?: boolean;
  readonly allow_ratio_contributions?: boolean;
}

declare const resolution: unique symbol;
interface ResolvedScope {
  readonly [resolution]: true;
  readonly dataset_version: number;
  readonly snapshot: Readonly<Pick<DatasetGrant['snapshot'], 'id' | 'observed_at' | 'complete'>>;
  readonly metric_version: number;
  readonly aggregation: MetricDefinition['aggregation'];
  readonly unit: string;
  readonly period: Period;
  readonly baseline_period?: Period;
  readonly budget: SessionBudget;
  readonly include_document_evidence: boolean;
  readonly allow_ratio_contributions: boolean;
}

export type ResolvedChangeRequest = AnalysisGoalRequest & ResolvedScope;

export type ResolvedAnomalyRequest = AnomalyGoalRequest & ResolvedScope & Readonly<{
  readonly baseline_period: Period;
  readonly allowed_dimensions: readonly [string];
  readonly bucket: AnomalyBucket;
  readonly season_length: number;
  readonly include_document_evidence: false;
  readonly allow_ratio_contributions: false;
}>;

export type ResolvedAnalysisRequest = ResolvedChangeRequest | ResolvedAnomalyRequest;

export interface SessionManifest {
  readonly manifest_id: string;
  readonly source: Readonly<Pick<AnalysisResult['source'], 'dataset' | 'version' | 'snapshot_id' | 'observed_at' | 'complete'>>;
  readonly metric: MetricReference;
  /** SHA-256 of the plan fingerprint input. */
  readonly plan_fingerprint: string;
  readonly planner_version: number;
  readonly operators: readonly Readonly<{ operator: string; version: number }>[];
  readonly replay_unavailable?: string;
}

export type Evidence = Readonly<{ evidence_id: string; manifest_ref: string }> & (
  | Readonly<{ kind: 'metric'; query_id: string; query_fingerprint: string;
      operator: string; operator_version: number }>
  | Readonly<{ kind: 'document'; reference: EvidenceReference }>
);

export interface Claim {
  readonly claim_id: string;
  readonly type: 'additive_contribution' | 'ratio_contribution';
  readonly group: Readonly<Record<string, string | null>>;
  /** Signed decimal or integer text, preserving precision and scale. */
  readonly delta: string;
  readonly total_delta: string;
  /** An approximate share, or null when a share cannot be reported. */
  readonly contribution_share: number | null;
  readonly unit: string;
  readonly evidence_ids: readonly string[];
  readonly verification: 'reconciled';
  readonly causal_claim: false;
}

type SessionFailureCode = 'ACCESS_DENIED' | 'INCOMPLETE_SOURCE' | 'INVALID_SOURCE' | 'INVALID_RESULT'
  | 'INVALID_GRAIN' | 'INVALID_RELATIONSHIP' | 'LIMIT_EXCEEDED' | 'OWNER_BUSY' | 'TIMEOUT' | 'EXECUTION_FAILED';

export function isAnalysisSessionFailure(code: unknown): code is SessionFailureCode;

export interface AnomalySeries {
  readonly time_dimension: string;
  readonly bucket: AnomalyBucket;
  readonly season_length: number;
  readonly baseline_buckets: number;
  readonly baseline_missing: number;
  readonly assessment_buckets: number;
  readonly assessment_missing: number;
  readonly assessed: number;
  readonly anomalies: readonly Readonly<{
    period: string;
    /** Exact aggregate text. The detector's statistics use binary64. */
    observed: string;
    direction: 'up' | 'down';
    /** Signed robust score, or null when the phase has zero MAD. */
    score: number | null;
    phase_samples: number;
    baseline_median: number;
    baseline_mad: number;
  }>[];
  readonly changes: readonly Readonly<{
    start: string; confirmed_at: string; direction: 'up' | 'down';
  }>[];
  readonly evidence_ids: readonly string[];
}

interface SessionResult<Outcome> {
  readonly outcome: Outcome;
  readonly manifest: SessionManifest;
  readonly claims: readonly Claim[];
  readonly evidence: readonly Evidence[];
  readonly warnings: readonly string[];
  /** Present only on anomaly discovery when both bucket series were read. */
  readonly series?: AnomalySeries;
}

type SessionRecord = Readonly<{
  session_id: string;
  budget_usage: Readonly<{ queries: number; elapsed_ms: number; depth: number }>;
}> & (
  | Readonly<{ status: 'queued' | 'running' | 'verifying'; error?: never; result?: never }>
  | Readonly<{ status: 'cancelled'; error: 'CANCELLED'; result?: never }>
  | Readonly<{ status: 'failed'; error: SessionFailureCode; result?: never }>
  | Readonly<{ status: 'completed'; result: SessionResult<'verified' | 'insufficient_data'>; error?: never }>
  | Readonly<{ status: 'partial'; result: SessionResult<'partial' | 'insufficient_data'>; error?: never }>
);

export type AnalysisSession = SessionRecord & Readonly<{ schema_version: 1; request: ResolvedAnalysisRequest }>;

/** Normalize a caller goal only after supplying the trusted host's allowlists and limits. */
export function validateAnalysisRequest(input: AnalysisGoalRequest, grant: AnalysisSessionGrant): ResolvedChangeRequest;
export function validateAnalysisRequest(input: AnomalyGoalRequest, grant: AnalysisSessionGrant): ResolvedAnomalyRequest;
export function validateAnalysisRequest(input: AnalysisGoalRequest | AnomalyGoalRequest,
  grant: AnalysisSessionGrant): ResolvedAnalysisRequest;

/** Enumerate the canonical UTC bucket starts of a bounded anomaly window. */
export function anomalyBucketStarts(window: Period, bucket: AnomalyBucket): string[];
/** Validate shape and references. Evidence verification and session orchestration are separate. */
export function validateAnalysisSession(input: SessionRecord, request: ResolvedAnalysisRequest): AnalysisSession;
