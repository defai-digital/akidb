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
/** Operator-reviewed text for people and agents. It never affects a plan or a permission. */
export interface Annotations {
  readonly description?: string;
  readonly synonyms?: readonly string[];
}
export interface DimensionDefinition extends Annotations {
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
export interface MetricReference {
  readonly metric: string;
  /** Must equal the registered version of that metric. */
  readonly version: number;
}
export type MetricExpression = MetricReference | {
  readonly op: 'add' | 'subtract' | 'multiply' | 'divide';
  readonly left: MetricExpression;
  readonly right: MetricExpression;
};
export type RatioPart = { readonly filter?: ColumnPredicate } & (
  | { readonly aggregation: 'count' }
  | { readonly aggregation: 'sum'; readonly column: string }
);
export type MetricDefinition = Annotations & {
  readonly version: number;
  readonly unit: string;
} & ({ readonly filter?: ColumnPredicate } & (
  | { readonly aggregation: 'count' }
  | { readonly aggregation: 'count_distinct' | 'sum' | 'avg' | 'min' | 'max'; readonly column: string }
  | { readonly aggregation: 'ratio_of_sums'; readonly numerator: string; readonly denominator: string }
)
  | { readonly aggregation: 'ratio'; readonly numerator: RatioPart; readonly denominator: RatioPart }
  /** Exact arithmetic over unrounded inputs, rounded once. */
  | { readonly aggregation: 'derived'; readonly expression: MetricExpression }
  /** Recomputed from the facts of whole buckets. Needs one bucketed time key and an aligned period. */
  | { readonly aggregation: 'cumulative'; readonly base: MetricReference;
      readonly window: Readonly<{ to_date: 'month' | 'quarter' | 'year' }> | Readonly<{ trailing: number }> }
  | { readonly aggregation: 'prior_period'; readonly base: MetricReference;
      readonly offset: Readonly<{ unit: 'bucket' | 'year'; count: number }> }
);
export interface RollupDefinition {
  readonly version: number;
  readonly dimensions: readonly string[];
  readonly metrics: readonly string[];
}
export interface DatasetDefinition {
  readonly dataset: string;
  readonly version: number;
  readonly columns: Readonly<Record<string, DatasetColumn>>;
  readonly grain: readonly string[];
  readonly time_field?: string;
  readonly dimensions: Readonly<Record<string, DimensionDefinition>>;
  readonly metrics: Readonly<Record<string, MetricDefinition>>;
  readonly relationships?: Readonly<Record<string, Relationship>>;
  readonly rollups?: Readonly<Record<string, RollupDefinition>>;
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
  readonly snapshot: Readonly<{ id: string; observed_at: string; complete: true;
    /** Days the host certifies as loaded. Windows and prior periods outside it carry a warning. */
    coverage?: Readonly<{ start: string; end_exclusive: string }> }>;
  readonly dimensions: readonly string[];
  readonly metrics: readonly string[];
  readonly profiles: readonly string[];
  readonly constraints?: readonly ColumnPredicate[];
  readonly budget: Readonly<{ max_rows: number; timeout_ms: number; max_bytes: number }>;
  readonly reuse?: import('./runtime.mjs').ReuseScope;
  /** Receipts for rollups that this caller may use. Requires `reuse`. */
  readonly rollups?: readonly RollupReceipt[];
  /** Scoped, read-only DuckDB execution. Preserve BIGINT as bigint and drain interruptions. */
  read(sql: string, bindings: (string | bigint)[], signal: AbortSignal):
    Promise<readonly Record<string, unknown>[]>;
}
export interface DatasetHost {
  readonly signal?: AbortSignal;
  /** On replay supply fresh snapshot reads, bypassing any host-managed result cache. */
  authorize(plan: AnalysisRequest | DatasetProfileRequest, signal: AbortSignal, operation: 'analyze' | 'profile',
    context?: Readonly<{ purpose: 'replay' | 'evidence' }>):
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
  /** Present when the grant lists rollups. Facts answer whenever no rollup qualifies. */
  readonly acceleration?: Readonly<{ rollup: string; version: number }>
    | Readonly<{ rollup: null; reason: 'NOT_BUILT' | 'NO_MATCH' | 'STALE' | 'UNAVAILABLE' }>;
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

/** Plain data returned after a build commits. Keep it with the host's snapshot record. */
export interface RollupWorkload {
  readonly workload: readonly Readonly<{
    id: string;
    request: AnalysisRequest;
    executions: number;
    raw_us: number;
    rollup_us: Readonly<Record<string, number>>;
  }>[];
  readonly candidates: readonly Readonly<{
    rollup: string;
    storage_bytes: number;
    build_us: number;
    maintenance_us: number;
  }>[];
  readonly budget: Readonly<{ max_bytes: number; max_build_us: number }>;
}
export interface RollupAdvice {
  readonly selected: readonly string[];
  readonly routes: readonly Readonly<{ id: string; rollup: string | null; read_us: number }>[];
  readonly storage_bytes: number;
  readonly build_us: number;
  readonly maintenance_us: number;
  readonly scan_us: number;
  readonly raw_us: number;
  readonly total_us: number;
  readonly savings_us: number;
}
/** Recommend exact rollups for up to 256 queries and 8 measured candidates over one horizon. */
export function adviseRollups(model: RegisteredDataset, input: RollupWorkload): RollupAdvice;

export interface RollupReceipt {
  readonly rollup: string;
  readonly version: number;
  readonly id: string;
  readonly rows: number;
  readonly shared: boolean;
}
export interface RollupBuildRequest {
  readonly rollup: string;
  readonly budget: Readonly<{ max_rows: number; timeout_ms: number }>;
  /** Serve every principal with the same workspace, constraints and policy version. Defaults to false. */
  readonly shared?: boolean;
  /** Older builds to drop in the same transaction. */
  readonly replaces?: readonly RollupReceipt[];
}
export interface RollupGrant extends DatasetGrant {
  readonly reuse: import('./runtime.mjs').ReuseScope;
  /**
   * Commit when the callback resolves and roll back when it rejects or the signal aborts.
   * Once the callback has resolved, finish COMMIT without checking the signal: the build
   * then returns its receipt even if the deadline passes during COMMIT. If COMMIT has not
   * settled one budget after the deadline, the build rejects with the abort reason.
   */
  transaction<T>(work: (execute: DatasetGrant['read']) => Promise<T>, signal: AbortSignal): Promise<T>;
}
export interface RollupHost {
  readonly signal?: AbortSignal;
  authorize(plan: Readonly<{ dataset: string; version: number; rollup: string; shared: boolean }>,
    signal: AbortSignal, operation: 'build'): RollupGrant | null | Promise<RollupGrant | null>;
}
/** Build one declared rollup from the authorized facts. */
export function buildRollup(model: RegisteredDataset, request: RollupBuildRequest,
  host: RollupHost): Promise<RollupReceipt>;
