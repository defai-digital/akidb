// Licensed under the Apache License, Version 2.0.

/** Optional trusted grant data. Omit it to disable reuse for a request. */
export interface ReuseScope {
  /** Stable principal identifier within the workspace. Never use a bearer token. */
  readonly principal_id: string;
  /** Version of the effective access rules, including row and column restrictions. */
  readonly policy_version: string;
  /** Versioned source identity, including any joined relations. */
  readonly source_version: string;
  /** Must change on corrections and deletions even when a cutoff is unchanged. */
  readonly data_revision: string;
}

export interface AnalyticsRuntimeOptions {
  /** Maximum active SDK requests. Defaults to one. */
  readonly max_concurrent?: number;
  /** Maximum waiting requests. Defaults to zero (refuse excess work). */
  readonly max_queued?: number;
  /** Serialized result and cache digest budget. Defaults to zero (off). */
  readonly cache_bytes?: number;
}

export interface AnalyticsHealth {
  readonly state: 'ready' | 'draining' | 'closed';
  readonly active: number;
  readonly queued: number;
  readonly peak_active: number;
  readonly peak_queued: number;
  /** Cumulative wait of requests admitted from the queue, in milliseconds. */
  readonly queue_wait_ms: number;
  readonly completed: number;
  readonly failed: number;
  readonly refused: number;
  readonly cancelled: number;
  readonly timed_out: number;
  /** Hits and misses count individual SQL reads, including partitions. */
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
  /** Snapshot parts validated, and parts accepted from an earlier validation. */
  readonly checks: number;
  readonly checks_reused: number;
  readonly cache_entries: number;
  readonly cache_bytes: number;
}

export interface AnalyticsRuntime {
  /** Supply the returned host to the SDK for each request. */
  host<T extends { authorize(...args: never[]): unknown }>(owner: T): T;
  /** Snapshot of process-local counters with no query or caller details. */
  health(): AnalyticsHealth;
  /** Invalidate cached results and prevent earlier reads from repopulating them. */
  clear(): void;
  /** Refuse new work, finish accepted requests, then discard the cache. */
  close(): Promise<void>;
}

/** Create a per-owner admission queue with optional bounded, in-memory reuse. */
export function createAnalyticsRuntime(options?: AnalyticsRuntimeOptions): AnalyticsRuntime;
