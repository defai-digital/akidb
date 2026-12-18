// Licensed under the Apache License, Version 2.0.

import type { RunGrant, RunMetric, RunRequest, RunResult } from './index.mjs';

/** One immutable revision. A tombstone has no payload. */
export type RunRefreshEvent = Readonly<{
  workspace_id: string;
  run_id: string;
  revision: bigint;
} & ({
  deleted: true;
  agent_id?: never;
  model_id?: never;
  completed_at?: never;
  outcome?: never;
} | {
  deleted?: false;
  agent_id: string | null;
  model_id: string | null;
  /** UTC timestamp with seconds and optional fractional seconds up to microseconds. */
  completed_at: string | null;
  outcome: string | null;
})>;

export type RunRefreshPosition = Omit<RunGrant['snapshot'], 'complete'> & {
  /** Contiguous delivery offset, independent of event revision. */
  readonly position: bigint;
};

interface RunRefreshFeed<T> {
  readonly version: 1;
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
export type RunRefreshBatch = RunRefreshFeed<RunRefreshEvent>;

/** Ordered, gap-free deliveries in (after, position]. */
export type RunRefreshDelta = RunRefreshFeed<RunRefreshEvent & { readonly position: bigint }> & {
  readonly from_snapshot_id: string;
  readonly after: bigint;
};

type MaybePromise<T> = T | Promise<T>;

export interface RunRefreshGrant extends Pick<RunGrant, 'workspace_id' | 'metrics' | 'dimensions' | 'budget'> {
  readonly principal_id: string;
  readonly policy_version: string;
  /** Versioned identity of this source and change stream. Rotate on replacement or reset. */
  readonly source_id: string;
  readonly snapshot: RunRefreshPosition & { readonly complete: true };
  readSnapshot(signal: AbortSignal): MaybePromise<RunRefreshBatch>;
  /** Return null or complete=false when exact coverage is unavailable. */
  readChanges?(from: RunRefreshPosition, signal: AbortSignal):
    MaybePromise<RunRefreshDelta | { readonly complete: false } | null>;
}

export interface RunMaterializationOptions {
  /** Dedicated absolute path to local, host-private derived state. */
  readonly filename: string;
  readonly request: RunRequest;
  /** Per input feed. Defaults to 1,000,000 events. */
  readonly max_events?: number;
  /**
   * Verify every Nth successful incremental publication against a full snapshot
   * rebuild. `0` disables verification. The in-memory count resets on open,
   * full-snapshot publication, verified publication and `clear()`.
   */
  readonly verify_every?: number;
  /** Main SQLite file. Defaults to 64 MiB, minimum 64 KiB. */
  readonly max_storage_bytes?: number;
  /** Needed for every operation and again before publishing a new snapshot. */
  authorize(plan: Required<RunRequest>, signal: AbortSignal, operation: 'read' | 'refresh'):
    MaybePromise<RunRefreshGrant | null>;
}

export interface RunRefreshResult extends Pick<RunResult, 'plan' | 'source' | 'exact' | 'rows'> {
  readonly method: 'current' | 'snapshot' | 'incremental';
  /** Present when an incremental refresh was verified against a full rebuild. */
  readonly verified?: true;
  readonly position: string;
  readonly metric_versions: Readonly<Partial<Record<RunMetric, 1>>>;
}

export interface RunMaterialization {
  /** Return only the exact currently authorized snapshot. */
  read(signal?: AbortSignal): Promise<RunRefreshResult>;
  /** Atomically publish and return the authorized snapshot or return the current result. */
  refresh(signal?: AbortSignal): Promise<RunRefreshResult>;
  /** Trusted host maintenance. Logically discard all derived state in this file. */
  clear(): void;
  close(): void;
}

/** Open a local, host-owned materialization for a single exact run analysis. */
export function openRunMaterialization(options: RunMaterializationOptions): Promise<RunMaterialization>;
