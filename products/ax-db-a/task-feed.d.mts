// Licensed under the Apache License, Version 2.0.

/** One committed effect from the AkiDB-S task protocol, envelope v1. */
export interface TaskEnvelope {
  readonly workspace_id: string;
  readonly task_id: string;
  readonly run_id: string;
  readonly attempt_id: string;
  readonly operation_id: string;
  readonly event_id: string;
  /** Base-10 integer without a sign or leading zeros. */
  readonly sequence: string;
  readonly destination: string;
  readonly payload: string;
}

export interface TaskEnvelopeDigests {
  readonly payload_sha256: string;
  readonly envelope_sha256: string;
  readonly document_id: string;
}

export type TaskDeliveryResult =
  | { readonly outcome: 'delivered'; readonly position: bigint; readonly envelope_sha256?: string }
  | { readonly outcome: 'conflict'; readonly position: bigint };

export type TaskFeedLookupResult =
  | { readonly status: 'absent' }
  | { readonly status: 'delivered' | 'conflict'; readonly position: bigint };

export interface TaskFeedHead {
  readonly position: bigint;
  readonly cutoff_revision: bigint;
  readonly snapshot_id: string;
}

/** One fact event decoded from a delivery payload. */
export type TaskFeedEvent = Readonly<Record<string, string | bigint | number | boolean | null | undefined> & {
  workspace_id: string;
  revision: bigint;
}>;

/** A published position or change offset. Only `id` and `position` identify the feed state. */
export interface TaskFeedPosition {
  readonly id: string;
  readonly position: bigint;
  readonly observed_at?: string;
  readonly cutoff_revision?: bigint;
  readonly complete?: true;
}

interface TaskFeedBatchRows<Row> {
  readonly version: number;
  readonly source_id: string;
  readonly workspace_id: string;
  readonly snapshot_id: string;
  readonly cutoff_revision: bigint;
  readonly position: bigint;
  readonly complete: true;
  readonly row_count: bigint;
  readonly rows: readonly Row[];
}

export type TaskFeedBatch = TaskFeedBatchRows<TaskFeedEvent & { readonly position: bigint }>;

export type TaskFeedDelta = TaskFeedBatchRows<TaskFeedEvent & { readonly position: bigint }> & {
  readonly from_snapshot_id: string;
  readonly after: bigint;
};

export interface TaskFeedOptions {
  /** Dedicated absolute path to local, host-private feed state. */
  readonly filename: string;
  readonly workspace_id: string;
  readonly destination: string;
  /** Versioned identity of this feed and materialization source. */
  readonly source_id: string;
  readonly version: number;
  /** Decode one stored payload into a fact event with a BIGINT revision. */
  decode(payload: string): TaskFeedEvent;
}

export interface TaskFeed {
  /** Compute the v1 payload, envelope and document digests for one envelope. */
  envelopeDigests(envelope: TaskEnvelope): TaskEnvelopeDigests;
  /** Append one effect idempotently, or report a conflict for the same operation. */
  deliver(envelope: TaskEnvelope): TaskDeliveryResult;
  /** Look up a durable delivery by operation and, optionally, envelope digest. */
  lookup(operation_id: string, envelope_sha256?: string): TaskFeedLookupResult;
  head(): TaskFeedHead;
  readSnapshot(): TaskFeedBatch;
  /** Return null when `from` is not a position this feed published. */
  readChanges(from: TaskFeedPosition): TaskFeedDelta | null;
  close(): void;
}

/** Open a private task feed for one workspace and destination. */
export function openTaskFeed(options: TaskFeedOptions): Promise<TaskFeed>;
