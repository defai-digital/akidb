import type { RegisteredDataset } from './catalog.mjs';
import type {
  AnalysisSession, AnomalyDiscoveryRequest, ComparisonGoalRequest, DiagnosisRequest, QualityProfileRequest,
} from './analysis-session.mjs';

export * from './runtime.mjs';
export * from './catalog.mjs';
export * from './import.mjs';
export * from './evidence.mjs';
export * from './statistics.mjs';
export * from './forecast.mjs';
export * from './refresh.mjs';
export * from './metric-refresh.mjs';
export * from './task-feed.mjs';
export * from './analysis-session.mjs';

export interface AnalysisReceiptKeyOptions {
  /** At least 32 bytes of host-held key material. */
  readonly key: Uint8Array;
}

export interface AnalysisReceiptPin {
  readonly policy: string;
  readonly source: string;
}

export interface AnalysisReceiptStep {
  readonly plan: Readonly<Record<string, unknown>>;
  readonly operation: 'analyze' | 'profile';
  readonly pin: AnalysisReceiptPin;
  readonly fallback: boolean;
  readonly limit: null | 'budget' | 'capacity';
  readonly id?: string;
  readonly input?: string;
}

export interface AnalysisReceipt {
  readonly input: DiagnosisRequest | AnomalyDiscoveryRequest | QualityProfileRequest | ComparisonGoalRequest;
  readonly retained: boolean;
  readonly initial: AnalysisReceiptPin;
  readonly steps: readonly AnalysisReceiptStep[];
}

export interface AnalysisReceiptRecord {
  readonly format: 'akidb-a-analysis-receipt';
  readonly version: 1;
  readonly session_id: string;
  readonly model_digest: string;
  readonly session: AnalysisSession;
  readonly receipt: AnalysisReceipt;
  readonly mac: string;
}

/** Export a published session's receipt as a keyed, JSON-serializable record. */
export function exportAnalysisReceipt(model: RegisteredDataset, session: AnalysisSession,
  options: AnalysisReceiptKeyOptions): AnalysisReceiptRecord;

/** Validate a keyed receipt record and register its rebuilt session in this process. */
export function importAnalysisReceipt(model: RegisteredDataset, record: AnalysisReceiptRecord,
  options: AnalysisReceiptKeyOptions): AnalysisSession;

export interface CountRollupOptions {
  /** Trusted, authorized SELECT without a statement terminator. */
  sourceSql: string;
  dimensions: readonly string[];
  groupingSets: readonly (readonly string[])[];
}

/** Produce one DuckDB statement. Pass the source bindings through unchanged. */
export function compileCountRollup(options: CountRollupOptions): string;

export type RunMetric = 'success_rate' | 'run_count';
export type RunDimension = 'agent_id' | 'model_id' | 'day';
export type AnalysisErrorCode =
  | 'INVALID_CATALOG' | 'VERSION_MISMATCH' | 'INVALID_GRAIN' | 'INVALID_RELATIONSHIP'
  | 'INVALID_REQUEST' | 'UNKNOWN_METRIC' | 'UNKNOWN_DIMENSION' | 'ACCESS_DENIED'
  | 'INCOMPLETE_SOURCE' | 'INVALID_SOURCE' | 'CONFLICTING_REVISION'
  | 'REPLAY_UNAVAILABLE' | 'UNKNOWN_EVIDENCE'
  | 'INVALID_RESULT' | 'LIMIT_EXCEEDED' | 'OWNER_BUSY' | 'CANCELLED' | 'TIMEOUT' | 'EXECUTION_FAILED';

export class AnalysisError extends Error {
  constructor(code: AnalysisErrorCode);
  readonly code: AnalysisErrorCode;
}

export interface RunRequest {
  readonly dataset: 'agent_runs';
  readonly metrics: readonly RunMetric[];
  readonly group_by: readonly RunDimension[];
  /** Include prefix subtotals, a grand total and a grouping_id on each row. */
  readonly rollup?: boolean;
  readonly period: Readonly<{ start: string; end_exclusive: string; timezone: 'UTC' }>;
  readonly mode: 'exact';
  readonly budget: Readonly<{ max_rows: number; timeout_ms: number }>;
}

export interface RunGrant {
  readonly reuse?: import('./runtime.mjs').ReuseScope;
  readonly workspace_id: string;
  /** Optional 1–64 sequential scans of the same pinned immutable snapshot. */
  readonly run_partitions?: number;
  readonly snapshot: Readonly<{
    id: string;
    cutoff_revision: bigint;
    observed_at: string;
    complete: true;
  }>;
  readonly metrics: readonly RunMetric[];
  readonly dimensions: readonly RunDimension[];
  readonly budget: Readonly<{ max_rows: number; timeout_ms: number; max_bytes: number }>;
  /** Read the entire result from the authorized main.agent_runs on this snapshot.
   *  Preserve BIGINT as bigint. Interrupt the read and discard results on abort. */
  read(sql: string, bindings: (string | bigint)[], signal: AbortSignal):
    Promise<readonly Record<string, unknown>[]>;
}

export interface RunHost {
  readonly signal?: AbortSignal;
  /** Grant this exact plan, including its period, or deny with null. */
  authorize(plan: Required<RunRequest>, signal: AbortSignal, operation: 'analyze' | 'profile'):
    RunGrant | null | Promise<RunGrant | null>;
}

export interface RunColumn {
  readonly type: 'VARCHAR' | 'DATE' | 'BIGINT' | 'DECIMAL(9,8)' | 'TIMESTAMP';
  readonly nullable: boolean;
}

export interface RunMetricDefinition extends RunColumn {
  readonly version: 1;
  readonly unit: 'fraction' | 'runs';
  readonly aggregation: 'count' | 'ratio_of_sums';
}

export const agentRuns: {
  readonly dataset: 'agent_runs';
  readonly version: 1;
  readonly columns: Readonly<Record<'workspace_id' | 'run_id' | 'revision' | 'agent_id' |
    'model_id' | 'completed_at' | 'outcome', RunColumn>>;
  readonly grain: readonly ['workspace_id', 'run_id'];
  readonly revision: 'revision';
  readonly time_field: 'completed_at';
  readonly timezone: 'UTC';
  readonly dimensions: readonly RunDimension[];
  readonly eligible_outcomes: readonly ['succeeded', 'failed'];
  readonly metrics: {
    readonly success_rate: RunMetricDefinition & {
      readonly numerator: 'succeeded_runs';
      readonly denominator: 'run_count';
      readonly zero_denominator: null;
      readonly rounding: 'half_even';
    };
    readonly run_count: RunMetricDefinition;
  };
};

export interface RunRow {
  readonly model_id?: string | null;
  readonly agent_id?: string | null;
  readonly day?: string | null;
  readonly grouping_id?: string;
  readonly run_count?: string;
  readonly success_rate?: string | null;
}

export type AkidbSTableColumnType =
  | 'VARCHAR' | 'BIGINT' | 'TIMESTAMP' | 'DATE' | 'BOOLEAN'
  | `DECIMAL(${number},${number})`;

export interface AkidbSTableColumn {
  readonly name: string;
  readonly type: AkidbSTableColumnType;
}

export interface AkidbSTableSource {
  /** Trusted SELECT without a statement terminator. Positional ?1 is bound to workspace_id. */
  readonly sql: string;
  readonly columns: readonly AkidbSTableColumn[];
}

export interface DuckDBResultLike {
  getRowObjects(): Promise<readonly Record<string, unknown>[]>;
  closeSync(): void;
}

export interface DuckDBPreparedStatementLike {
  bind(values: readonly unknown[]): void;
  run(): Promise<{ closeSync(): void }>;
  destroySync(): void;
}

export interface DuckDBConnectionLike {
  run(sql: string, bindings?: readonly unknown[]): Promise<DuckDBResultLike>;
  prepare(sql: string): Promise<DuckDBPreparedStatementLike>;
}

export interface AkidbSSnapshotOptions {
  /** Offline AkiDB-S SQLite backup or export. */
  readonly file: string;
  /** Host-owned DuckDB connection. */
  readonly connection: DuckDBConnectionLike;
  readonly workspace_id: string;
  readonly marker: Readonly<{ sql: string }>;
  readonly tables: Readonly<Record<string, AkidbSTableSource>>;
  readonly limits?: Readonly<{ max_rows?: number; max_bytes?: number }>;
}

export interface AkidbSSnapshotDescriptor {
  readonly id: string;
  readonly observed_at: string;
  readonly cutoff_revision: bigint;
  readonly complete: true;
  readonly coverage: Readonly<{ start: string; end_exclusive: string; timezone: 'UTC' }>;
}

export interface StagedAkidbSSnapshot {
  readonly snapshot: AkidbSSnapshotDescriptor;
  readonly tables: Record<string, bigint>;
  readonly source_sha256: string;
}

/** Stage an offline AkiDB-S SQLite snapshot into a host-owned DuckDB connection. */
export function stageAkidbSSnapshot(options: AkidbSSnapshotOptions): Promise<StagedAkidbSSnapshot>;

export interface RunResult {
  readonly query_id: string;
  readonly run_partitions: number;
  readonly plan: Required<RunRequest>;
  readonly schema: readonly ((RunColumn & { readonly name: RunDimension | 'grouping_id' })
    | (RunMetricDefinition & { readonly name: RunMetric }))[];
  readonly source: Readonly<{
    dataset: 'agent_runs'; version: 1; snapshot_id: string; cutoff_revision: string;
    observed_at: string; complete: true;
  }>;
  readonly exact: true;
  readonly cache: 'disabled' | 'hit' | 'miss';
  readonly warnings: readonly string[];
  readonly evidence: readonly never[];
  readonly rows: readonly RunRow[];
  readonly elapsed_ms: number;
}

/** Authorize and execute one exact v1 run analysis through a trusted host. */
export function analyzeRuns(request: RunRequest, host: RunHost): Promise<RunResult>;

export interface RunProfileRequest extends Pick<RunRequest, 'dataset' | 'period' | 'budget' | 'mode'> {
  readonly field: RunDimension;
}

export interface RunProfileResult extends RunResult {
  readonly profile: {
    readonly field: RunDimension;
    readonly method: 'exact_frequency_table';
    readonly sampled: false;
    readonly run_count: string;
    readonly missing: string;
    readonly distinct: string;
    readonly range: Readonly<{ min: string; max: string }> | null;
    readonly quantiles: Readonly<{ method: 'nearest_rank'; p25: string; p50: string; p75: string }> | null;
  };
}

/** Return an exact frequency table and summary for one permitted run dimension. */
export function profileRuns(request: RunProfileRequest, host: RunHost): Promise<RunProfileResult>;
