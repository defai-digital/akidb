// Licensed under the Apache License, Version 2.0.

import type {
  AnalysisRequest, AnalysisResult, ColumnPredicate, DatasetGrant, RegisteredDataset,
} from './index.mjs';

/** One immutable revision keyed by the dataset grain. */
export type MetricRefreshEvent = Readonly<Record<string, string | bigint | number | boolean | null | undefined> & {
  workspace_id: string;
  revision: bigint;
}>;

export type MetricRefreshPosition = Readonly<{
  id: string;
  observed_at: string;
  cutoff_revision: bigint;
  position: bigint;
}>;

interface MetricRefreshFeed<T> {
  readonly version: number;
  readonly source_id: string;
  readonly workspace_id: string;
  readonly snapshot_id: string;
  readonly cutoff_revision: bigint;
  readonly position: bigint;
  readonly complete: true;
  readonly row_count: bigint;
  readonly rows: readonly T[] | AsyncIterable<readonly T[]>;
}

/** Full visible history, including superseded revisions and tombstones. */
export type MetricRefreshBatch = MetricRefreshFeed<MetricRefreshEvent>;

/** Ordered, gap-free deliveries in (after, position]. */
export type MetricRefreshDelta = MetricRefreshFeed<MetricRefreshEvent & { readonly position: bigint }> & {
  readonly from_snapshot_id: string;
  readonly after: bigint;
};

type MetricMaybePromise<T> = T | Promise<T>;

export interface MetricRefreshGrant extends Pick<
  DatasetGrant, 'workspace_id' | 'metrics' | 'dimensions' | 'constraints' | 'budget'
> {
  readonly dataset: RegisteredDataset;
  readonly principal_id: string;
  readonly policy_version: string;
  /** Versioned identity of this source and change stream. */
  readonly source_id: string;
  readonly snapshot: MetricRefreshPosition & {
    readonly complete: true;
    readonly coverage?: Readonly<{ start: string; end_exclusive: string }>;
  };
  readSnapshot(signal: AbortSignal): MetricMaybePromise<MetricRefreshBatch>;
  readChanges?(from: MetricRefreshPosition, signal: AbortSignal):
    MetricMaybePromise<MetricRefreshDelta | { readonly complete: false } | null>;
}

export interface MetricMaterializationOptions {
  /** Dedicated absolute path to local, host-private derived state. */
  readonly filename: string;
  readonly model: RegisteredDataset;
  readonly request: AnalysisRequest;
  readonly max_events?: number;
  readonly verify_every?: number;
  readonly max_storage_bytes?: number;
  authorize(plan: Readonly<AnalysisRequest>, signal: AbortSignal, operation: 'read' | 'refresh'):
    MetricMaybePromise<MetricRefreshGrant | null>;
}

export interface MetricRefreshResult extends Pick<
  AnalysisResult, 'plan' | 'schema' | 'source' | 'exact' | 'warnings' | 'rows' | 'groups_evaluated'
> {
  readonly method: 'current' | 'snapshot' | 'incremental';
  readonly verified?: true;
  readonly position: string;
  readonly metric_versions: Readonly<Record<string, number>>;
}

export interface MetricMaterialization {
  read(signal?: AbortSignal): Promise<MetricRefreshResult>;
  refresh(signal?: AbortSignal): Promise<MetricRefreshResult>;
  clear(): void;
  close(): void;
}

/** Open local derived state for one exact additive metric request. */
export function openMetricMaterialization(options: MetricMaterializationOptions): Promise<MetricMaterialization>;
