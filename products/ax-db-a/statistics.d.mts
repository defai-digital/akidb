// Licensed under the Apache License, Version 2.0.

type Series = readonly (number | null)[];
type Direction = 'up' | 'down';
type Key = readonly (string | null)[];

interface StatisticalResult {
  readonly version: 1;
  readonly n: number;
  readonly warnings: readonly string[];
}

interface Calendar {
  /** Civil dates in the chosen zone. Month ranges begin and end on day one. */
  readonly start: string;
  readonly end_exclusive: string;
  readonly timezone: string;
  readonly bucket: 'day' | 'month';
  /** A positive number of buckets, or the same civil date a year earlier. */
  readonly lag?: number | 'year';
  /** Complete trailing buckets, including the current one. Defaults to three. */
  readonly window?: number;
  readonly duplicates?: 'reject' | 'include';
}

export type PeriodComparisonRequest = Calendar & (
  | { readonly aggregation: 'sum' | 'mean';
      readonly observations: readonly Readonly<{ at: string; value: number | null }>[] }
  | { readonly aggregation: 'ratio_of_sums';
      readonly observations: readonly Readonly<{ at: string; numerator: number | null; denominator: number | null }>[] }
);

export interface PeriodComparisonRow {
  readonly period: string;
  readonly n: number;
  readonly missing: number;
  readonly value: number | null;
  readonly previous: number | null;
  readonly difference: number | null;
  /** Signed fraction of the previous value. Null for zero or absent baselines. */
  readonly relative_change: number | null;
  readonly moving_average: number | null;
}

export interface PeriodComparisonResult extends StatisticalResult, Required<Calendar> {
  readonly method: 'calendar_periods';
  readonly aggregation: PeriodComparisonRequest['aggregation'];
  readonly missing: number;
  readonly repeated: number;
  readonly rows: readonly PeriodComparisonRow[];
}

/** Compare authorized timestamped observations. Each instant must include a UTC offset. */
export function comparePeriods(request: PeriodComparisonRequest): PeriodComparisonResult;

export interface AnomalyRequest {
  /** Fixed historical observations. Preserve missing intervals as null in both arrays. */
  readonly baseline: Series;
  /** Consecutive observations starting one interval after the baseline. */
  readonly values: Series;
  readonly method?: 'seasonal_mad';
  readonly point_alpha?: never;
  readonly season_length?: number;
  readonly threshold?: number;
  readonly shift_threshold?: number;
  readonly change_window?: number;
  /** Strict absolute floor in the original units, including phases with MAD zero. */
  readonly minimum_deviation?: number;
}

export interface AnomalyResult extends StatisticalResult, Required<Omit<AnomalyRequest, 'baseline' | 'values' | 'method' | 'point_alpha'>> {
  readonly method: 'seasonal_mad';
  readonly phases: readonly Readonly<{ phase: number; n: number; median: number | null; mad: number | null }>[];
  readonly missing: number;
  readonly baseline_missing: number;
  readonly assessed: number;
  readonly anomalies: readonly Readonly<{ index: number; phase: number; direction: Direction; score: number | null }>[];
  readonly changes: readonly Readonly<{ start: number; confirmed_at: number; direction: Direction }>[];
}

/** Use only with independent Gaussian residuals of common variance across phases. */
export interface PooledAnomalyRequest extends Omit<AnomalyRequest, 'method' | 'threshold' | 'point_alpha'> {
  readonly method: 'seasonal_pooled_t';
  /** Two-sided per-observation risk, 0.0001 to 0.5. Defaults to 0.0027. */
  readonly point_alpha?: number;
  readonly threshold?: never;
}

export interface PooledAnomalyResult extends Omit<AnomalyResult, 'method' | 'threshold' | 'phases'> {
  readonly method: 'seasonal_pooled_t';
  readonly point_alpha: number;
  readonly degrees_of_freedom: number;
  readonly pooled_sd: number | null;
  readonly threshold: number | null;
  readonly phases: readonly Readonly<{
    phase: number; n: number; mean: number | null; prediction_scale: number | null;
  }>[];
}

/** Score future observations against fixed phase means using pooled prediction intervals. */
export function detectAnomalies(request: PooledAnomalyRequest): PooledAnomalyResult;
/** Flag individual deviations and sustained directional runs against fixed seasonal medians. */
export function detectAnomalies(request: AnomalyRequest): AnomalyResult;

interface ChangeCell {
  readonly key: Key;
  readonly before: string;
  readonly after: string;
}

interface ChangeTotals {
  readonly dimensions: readonly string[];
  readonly before_total: string;
  readonly after_total: string;
}

export type ChangeExplanationRequest = ChangeTotals & { readonly rows: readonly ChangeCell[] } & (
  | { readonly aggregation: 'count'; readonly scale?: 0 }
  | { readonly aggregation: 'sum'; readonly scale?: number }
);

export interface ChangeExplanationResult extends StatisticalResult, ChangeTotals {
  readonly method: 'additive_difference';
  readonly aggregation: 'sum' | 'count';
  readonly interpretation: 'association';
  readonly scale: number;
  readonly difference: string;
  readonly contributions: readonly (ChangeCell & { readonly difference: string })[];
}

/** Reconcile disjoint cell contributions exactly using fixed-scale decimal strings. */
export function explainChange(request: ChangeExplanationRequest): ChangeExplanationResult;

export interface CorrelationRequest {
  readonly method: 'pearson' | 'spearman';
  readonly x: Series;
  readonly y: Series;
}

export interface CorrelationResult extends StatisticalResult {
  readonly method: CorrelationRequest['method'];
  readonly interpretation: 'association';
  readonly missing: number;
  readonly coefficient: number | null;
}

/** Descriptive correlation of complete pairs, with average ranks for ties. */
export function correlate(request: CorrelationRequest): CorrelationResult;

export interface GroupComparisonRequest {
  readonly design: 'independent';
  readonly groups: readonly Readonly<{ name: string; values: Series }>[];
  /** Family confidence level in [0.5, 0.9999]. Defaults to 0.95. */
  readonly confidence?: number;
}

export interface GroupContrast {
  readonly left: string;
  readonly right: string;
  /** Left mean minus right mean. */
  readonly difference: number | null;
  readonly standard_error: number | null;
  readonly degrees_of_freedom: number | null;
  readonly p_value: number | null;
  readonly p_adjusted: number | null;
  readonly confidence_interval: readonly [number, number] | null;
  readonly significant: boolean | null;
  readonly warning: 'INSUFFICIENT_SAMPLE' | 'ZERO_STANDARD_ERROR' | 'NUMERIC_RANGE' | 'P_VALUE_UNDERFLOW' | null;
}

export interface GroupComparisonResult {
  readonly version: 1;
  readonly method: 'welch_t';
  readonly alternative: 'two-sided';
  readonly confidence: number;
  readonly adjustment: 'bonferroni';
  readonly family_size: number;
  readonly assumptions: readonly string[];
  readonly groups: readonly Readonly<{ name: string; n: number; missing: number; mean: number | null }>[];
  readonly contrasts: readonly GroupContrast[];
  readonly warnings: readonly string[];
}

/** Pairwise Welch tests with Bonferroni simultaneous intervals for independent samples. */
export function compareGroups(request: GroupComparisonRequest): GroupComparisonResult;
