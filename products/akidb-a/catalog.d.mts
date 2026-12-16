// Licensed under the Apache License, Version 2.0.

export type DatasetType = 'VARCHAR' | 'INTEGER' | 'BIGINT' | 'BOOLEAN' | 'DATE' | 'TIMESTAMP'
  | `DECIMAL(${number},${number})`;
export interface DatasetColumn {
  readonly type: DatasetType;
  readonly nullable: boolean;
  readonly unit?: string;
}
export interface Relationship {
  readonly table: string;
  readonly version: number;
  readonly cardinality: 'many_to_one' | 'one_to_one';
  readonly key: string;
  readonly target_key: string;
  readonly columns: Readonly<Record<string, DatasetColumn>>;
}
export interface DimensionDefinition {
  readonly version: number;
  readonly column: string;
  readonly relationship?: string;
  readonly bucket?: 'day' | 'week' | 'month' | 'quarter' | 'year';
}
type Predicate =
  | { readonly op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte'; readonly value: string }
  | { readonly op: 'is_null' | 'not_null'; readonly value?: never };
export type ColumnPredicate = Predicate & { readonly column: string };
export type DimensionPredicate = Predicate & { readonly dimension: string };
export type MetricDefinition = {
  readonly version: number;
  readonly unit: string;
  readonly filter?: ColumnPredicate;
} & (
  | { readonly aggregation: 'count' }
  | { readonly aggregation: 'count_distinct' | 'sum' | 'avg' | 'min' | 'max'; readonly column: string }
  | { readonly aggregation: 'ratio_of_sums'; readonly numerator: string; readonly denominator: string }
);
export interface DatasetDefinition {
  readonly dataset: string;
  readonly version: number;
  readonly columns: Readonly<Record<string, DatasetColumn>>;
  readonly grain: readonly string[];
  readonly time_field?: string;
  readonly dimensions: Readonly<Record<string, DimensionDefinition>>;
  readonly metrics: Readonly<Record<string, MetricDefinition>>;
  readonly relationships?: Readonly<Record<string, Relationship>>;
}

declare const registration: unique symbol;
export interface RegisteredDataset extends DatasetDefinition {
  readonly [registration]: true;
  readonly dimensions: Readonly<Record<string, DimensionDefinition & DatasetColumn>>;
  readonly relationships: Readonly<Record<string, Relationship>>;
}

/** Register a trusted host model. Keep the immutable return value for authorization. */
export function registerDataset(model: DatasetDefinition): RegisteredDataset;

export interface DatasetRequest {
  readonly dataset: string;
  readonly version: number;
  readonly mode: 'exact';
  readonly budget: Readonly<{ max_rows: number; timeout_ms: number }>;
  readonly period?: Readonly<{ start: string; end_exclusive: string; timezone: 'UTC' }>;
  readonly filters?: readonly DimensionPredicate[];
}
export interface AnalysisRequest extends DatasetRequest {
  readonly group_by: readonly string[];
  readonly grouping?: 'detail' | 'rollup' | 'cube';
  readonly metrics: readonly string[];
  readonly top_k?: Readonly<{ metric: string; limit: number }>;
}
export interface DatasetProfileRequest extends DatasetRequest {
  readonly field: string;
}

export interface DatasetGrant {
  /** Must be the registration object supplied to the SDK. */
  readonly dataset: RegisteredDataset;
  readonly workspace_id: string;
  readonly snapshot: Readonly<{ id: string; observed_at: string; complete: true }>;
  readonly dimensions: readonly string[];
  readonly metrics: readonly string[];
  readonly profiles: readonly string[];
  readonly constraints?: readonly ColumnPredicate[];
  readonly budget: Readonly<{ max_rows: number; timeout_ms: number; max_bytes: number }>;
  readonly reuse?: import('./runtime.mjs').ReuseScope;
  /** Scoped, read-only DuckDB execution. Preserve BIGINT as bigint and drain interruptions. */
  read(sql: string, bindings: (string | bigint)[], signal: AbortSignal):
    Promise<readonly Record<string, unknown>[]>;
}
export interface DatasetHost {
  readonly signal?: AbortSignal;
  authorize(plan: AnalysisRequest | DatasetProfileRequest, signal: AbortSignal, operation: 'analyze' | 'profile'):
    DatasetGrant | null | Promise<DatasetGrant | null>;
}
export interface ResultColumn {
  readonly name: string;
  readonly type: DatasetType | 'HUGEINT' | 'DECIMAL';
  readonly nullable: boolean;
  readonly version?: number;
  readonly unit?: string;
  readonly bucket?: DimensionDefinition['bucket'];
  readonly timezone?: 'UTC';
  readonly aggregation?: MetricDefinition['aggregation'];
  readonly scale?: number;
  readonly rounding?: 'half_even';
}
export type RedactedPlan<T extends DatasetRequest> = Omit<T, 'filters'> & {
  readonly filters: readonly Pick<DimensionPredicate, 'dimension' | 'op'>[];
};
export interface DatasetResult<T extends DatasetRequest> {
  readonly query_id: string;
  readonly plan: RedactedPlan<T>;
  readonly schema: readonly ResultColumn[];
  readonly source: Readonly<{
    dataset: string; version: number; snapshot_id: string; observed_at: string; complete: true;
    relationships: Readonly<Record<string, number>>;
    dimensions: Readonly<Record<string, number>>;
    metrics: Readonly<Record<string, number>>;
  }>;
  readonly exact: true;
  readonly cache: 'disabled' | 'hit' | 'miss';
  readonly warnings: readonly string[];
  readonly evidence: readonly never[];
  readonly elapsed_ms: number;
}
export interface AnalysisResult extends DatasetResult<AnalysisRequest> {
  readonly method: 'exact_aggregation';
  readonly groups_evaluated: number;
  readonly rows: readonly Readonly<Record<string, string | null>>[];
}
export interface DatasetProfileResult extends DatasetResult<DatasetProfileRequest> {
  readonly method: 'exact_frequency_table';
  readonly rows: readonly Readonly<{ value: string | null; frequency: string }>[];
  readonly profile: Readonly<{
    field: string; sampled: false; row_count: string; missing: string; distinct: string;
    range: Readonly<{ min: string; max: string }> | null;
    quantiles: Readonly<{ method: 'nearest_rank'; p25: string; p50: string; p75: string }> | null;
  }>;
}

/** Analyze an authorized complete snapshot, with bounded output and no raw SQL input. */
export function analyze(model: RegisteredDataset, request: AnalysisRequest,
  host: DatasetHost): Promise<AnalysisResult>;
/** Return all frequencies and an exact profile, or fail if the result exceeds the budget. */
export function profileDataset(model: RegisteredDataset, request: DatasetProfileRequest,
  host: DatasetHost): Promise<DatasetProfileResult>;
