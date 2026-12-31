// Licensed under the Apache License, Version 2.0.

import type { AnalysisResult, DatasetGrant, DimensionDefinition, MetricDefinition, MetricReference } from '../catalog.mjs';
import type { EvidenceReference } from '../evidence.mjs';
import type { GroupComparisonResult } from '../statistics.mjs';

export interface SessionBudget {
  readonly max_queries: number;
  readonly timeout_ms: number;
  readonly max_depth: number;
  readonly top_k: number;
  readonly max_candidate_dimensions: number;
}

type Period = Readonly<{ start: string; end_exclusive: string; timezone: 'UTC' }>;
type InputPeriod = Omit<Period, 'timezone'> & Partial<Pick<Period, 'timezone'>>;

export function gcd(a: bigint, b: bigint): bigint;

export interface AnalysisGoalRequest {
  readonly goal: 'diagnose_change';
  readonly dataset: string;
  readonly metric: string;
  readonly period: InputPeriod;
  readonly baseline_period?: InputPeriod;
  readonly allowed_dimensions: readonly string[];
  /** Follow ranked displayed groups in dimension order. */
  readonly drill_down?: boolean;
  /** With drill_down enabled, follow up to two root paths, each through its strongest visible descendants. */
  readonly max_branches?: 1 | 2;
  /** With single-path drill_down, follow supplied order or choose each next dimension from the data. */
  readonly dimension_order?: 'supplied' | 'adaptive';
  readonly budget?: Readonly<Partial<SessionBudget>>;
  readonly include_document_evidence?: boolean;
}

export interface AnomalyGoalRequest extends Pick<AnalysisGoalRequest, 'dataset' | 'metric' | 'period' | 'budget'> {
  readonly goal: 'discover_anomaly';
  readonly baseline_period: InputPeriod;
  readonly time_dimension: string;
  readonly season_length?: number;
}

export interface QualityGoalRequest extends Pick<AnalysisGoalRequest,
    'dataset' | 'metric' | 'period' | 'allowed_dimensions' | 'budget'> {
  readonly goal: 'profile_quality';
  readonly baseline_period: InputPeriod;
  readonly time_dimension: string;
}

export interface ComparisonGoalRequest extends Pick<AnalysisGoalRequest, 'dataset' | 'metric' | 'period' | 'budget'> {
  readonly goal: 'compare_groups';
  readonly group_dimension: string;
  readonly unit_dimension: string;
  readonly groups: readonly string[];
}

export interface ComparisonDesign extends Pick<ComparisonGoalRequest,
    'metric' | 'group_dimension' | 'unit_dimension' | 'groups'> {
  readonly design: 'independent';
  readonly version: number;
  readonly minimum_units: number;
}

export interface PopulationGate {
  readonly metric: string;
  readonly time_dimension: string;
  readonly minimum_per_bucket: number;
}

type AnalysisGoal = AnalysisGoalRequest | AnomalyGoalRequest | QualityGoalRequest | ComparisonGoalRequest;
export function copyAnalysisGoal(input: AnalysisGoal): AnalysisGoal & { period: Period; baseline_period?: Period };

export type AnomalyBucket = 'day' | 'month';
export const maxAnomalyBuckets: 1000;

export interface AnalysisSessionGrant extends Pick<DatasetGrant, 'dataset' | 'metrics' | 'dimensions' | 'snapshot'> {
  readonly profiles?: readonly string[];
  /** A catalog grant can also carry per-query row and byte limits for the executor. */
  readonly budget?: Readonly<Partial<SessionBudget & Pick<DatasetGrant['budget'], 'max_rows' | 'max_bytes'>>>;
  readonly allow_document_evidence?: boolean;
  readonly allow_ratio_contributions?: boolean;
  readonly comparison_design?: ComparisonDesign;
  readonly population_gate?: PopulationGate;
  readonly anomaly_minimum_deviations?: Readonly<Record<string, number>>;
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
  readonly population_gate?: PopulationGate & Readonly<{ metric_version: number; bucket: AnomalyBucket }>;
}

export type ResolvedChangeRequest = AnalysisGoalRequest & ResolvedScope;

export type ResolvedAnomalyRequest = AnomalyGoalRequest & ResolvedScope & Readonly<{
  readonly baseline_period: Period;
  readonly allowed_dimensions: readonly [string];
  readonly bucket: AnomalyBucket;
  readonly season_length: number;
  readonly minimum_deviation?: number;
  readonly include_document_evidence: false;
  readonly allow_ratio_contributions: false;
}>;

export type ResolvedQualityRequest = QualityGoalRequest & ResolvedScope & Readonly<{
  readonly baseline_period: Period;
  readonly bucket: AnomalyBucket;
  readonly include_document_evidence: false;
  readonly allow_ratio_contributions: false;
}>;

export type ResolvedComparisonRequest = ComparisonGoalRequest & ResolvedScope & Readonly<{
  readonly allowed_dimensions: readonly [string, string];
  readonly design_version: number;
  readonly minimum_units: number;
  readonly include_document_evidence: false;
  readonly allow_ratio_contributions: false;
}>;

export type ResolvedAnalysisRequest = ResolvedChangeRequest | ResolvedAnomalyRequest | ResolvedQualityRequest
  | ResolvedComparisonRequest;

export interface SessionManifest {
  readonly manifest_id: string;
  readonly source: Readonly<Pick<AnalysisResult['source'], 'dataset' | 'version' | 'snapshot_id' | 'observed_at' | 'complete'>
    & { coverage: Period | null }>;
  readonly metric: MetricReference;
  readonly semantics: Readonly<{
    grain: Readonly<{ scope: 'workspace'; key_count: number }>;
    dimensions: readonly Readonly<{
      dimension: string; version: number; nullable: boolean; bucket?: DimensionDefinition['bucket'];
      join?: Readonly<{ version: number; cardinality: 'many_to_one' | 'one_to_one' }>;
    }>[];
    unit: string; timezone: 'UTC'; aggregation: MetricDefinition['aggregation'];
    nulls: 'sql_aggregate'; division_by_zero: 'null';
    ranking?: Readonly<{
      order: 'absolute_contribution_desc'; tie_break: 'utf16_asc_nulls_last'; prefer_visible: boolean;
      max_branches?: 2;
      dimension_order?: 'adaptive';
    }>;
  }>;
  /** SHA-256 of the plan fingerprint input. */
  readonly plan_fingerprint: string;
  /** Stable over replay, including evidence links and excluding volatile query IDs. */
  readonly result_fingerprint: string;
  readonly planner_version: number;
  readonly operators: readonly Readonly<{ operator: string; version: number }>[];
  readonly replay_unavailable?: string;
  readonly replay_of?: string;
}

export interface ClaimNode {
  readonly claim_id: string;
  /** JSON pointer relative to the session result. */
  readonly path: string;
  readonly operator: string;
  readonly evidence_indices: readonly number[];
  readonly parent_claim_id?: string;
}

export type Evidence = Readonly<{ evidence_id: string; manifest_ref: string }> & (
  | Readonly<{ kind: 'metric'; query_id: string; query_fingerprint: string;
      window?: 'baseline' | 'assessment'; dimension?: string | null;
      operator: string; operator_version: number;
      /** Marks a candidate pair evaluated but not chosen by an adaptive drill-down. */
      candidate?: true }>
  | Readonly<{ kind: 'document'; reference: EvidenceReference }>
);

export interface Claim {
  readonly claim_id: string;
  /** For a nested group, the parent supplies the local total and the share denominator. */
  readonly parent_claim_id?: string;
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
  /** Present on adaptive drill-down level claims; absent on supplied-order claims. */
  readonly dimension_selection?: Readonly<{
    readonly order: 'adaptive';
    readonly candidates: readonly Readonly<{
      readonly dimension: string;
      readonly leading_contribution: string;
    }>[];
  }>;
}

/** One aggregate of the omitted cells for each ranked breakdown. */
export interface ContributionRemainder extends Omit<Claim, 'group'> {
  readonly dimension: string;
  readonly omitted_groups: number;
}

type SessionFailureCode = 'ACCESS_DENIED' | 'INCOMPLETE_SOURCE' | 'INVALID_SOURCE' | 'INVALID_RESULT'
  | 'INVALID_GRAIN' | 'INVALID_RELATIONSHIP' | 'LIMIT_EXCEEDED' | 'OWNER_BUSY' | 'TIMEOUT' | 'EXECUTION_FAILED';

export function isAnalysisSessionFailure(code: unknown): code is SessionFailureCode;

export interface SeasonalTrend {
  readonly method: 'seasonal_theil_sen';
  /** Descriptive binary64 estimate in metric units per UTC calendar bucket. */
  readonly slope_per_bucket: number;
  readonly direction: 'up' | 'down' | 'flat';
  readonly observations: number;
  readonly phases: number;
  readonly phase_observations: readonly number[];
  readonly pairs: number;
  readonly first_period: string;
  readonly last_period: string;
}

export interface AnomalySeries {
  readonly method: Readonly<{
    name: 'seasonal_mad'; version: 1; threshold: 3.5; shift_threshold: 2;
    change_window: 3; minimum_deviation: number; minimum_samples: 5;
    phases: readonly Readonly<{ phase: number; baseline_samples: number; assessment_samples: number }>[];
  }>;
  readonly time_dimension: string;
  readonly bucket: AnomalyBucket;
  readonly season_length: number;
  readonly baseline_buckets: number;
  readonly baseline_missing: number;
  readonly assessment_buckets: number;
  readonly assessment_missing: number;
  readonly assessed: number;
  /** Requires at least five baseline and five assessment observations per phase. */
  readonly trend?: SeasonalTrend;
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

type QualityWindow = Readonly<{ buckets: number; missing_buckets: number; row_count: string }>;
export interface PopulationSummary {
  readonly baseline: QualityWindow & Readonly<{ low_buckets: number }>;
  readonly assessment: QualityWindow & Readonly<{ low_buckets: number }>;
  readonly evidence_ids: readonly [string, string];
}
type FrequencySummary = Readonly<{ row_count: string; missing: string; distinct: string }>;

export interface DataQuality {
  readonly time_dimension: string;
  readonly bucket: AnomalyBucket;
  readonly baseline: QualityWindow;
  readonly assessment: QualityWindow;
  readonly evidence_ids: readonly string[];
  readonly dimensions: readonly Readonly<{
    dimension: string;
    baseline: FrequencySummary;
    assessment: FrequencySummary;
    /** Exact total variation distance including the NULL category. */
    distribution_shift: Readonly<{ method: 'total_variation'; numerator: string; denominator: string }>;
    evidence_ids: readonly string[];
  }>[];
}

export interface VerifiedComparison extends GroupComparisonResult {
  readonly confidence: 0.95;
  readonly group_dimension: string;
  readonly unit_dimension: string;
  readonly design_version: number;
  readonly minimum_units: number;
  readonly causal_claim: false;
  readonly evidence_ids: readonly [string];
}

interface SessionResult<Outcome> {
  readonly outcome: Outcome;
  readonly manifest: SessionManifest;
  readonly claim_graph: readonly ClaimNode[];
  readonly claims: readonly Claim[];
  readonly remainders?: readonly ContributionRemainder[];
  readonly evidence: readonly Evidence[];
  readonly warnings: readonly string[];
  /** Present only on anomaly discovery when both bucket series were read. */
  readonly series?: AnomalySeries;
  /** Present only when quality profiling measured both calendar windows. */
  readonly quality?: DataQuality;
  /** The full predeclared family, available only after every planned test succeeds. */
  readonly comparison?: VerifiedComparison;
  readonly population?: PopulationSummary;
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
export function validateAnalysisRequest(input: QualityGoalRequest, grant: AnalysisSessionGrant): ResolvedQualityRequest;
export function validateAnalysisRequest(input: ComparisonGoalRequest, grant: AnalysisSessionGrant): ResolvedComparisonRequest;
export function validateAnalysisRequest(input: AnalysisGoal, grant: AnalysisSessionGrant): ResolvedAnalysisRequest;

/** Enumerate the canonical UTC bucket starts of a bounded anomaly window. */
export function anomalyBucketStarts(window: Period, bucket: AnomalyBucket): string[];
/** Validate shape and references. Evidence verification and session orchestration are separate. */
export function validateAnalysisSession(input: SessionRecord, request: ResolvedAnalysisRequest): AnalysisSession;
