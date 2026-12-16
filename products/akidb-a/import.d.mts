// Licensed under the Apache License, Version 2.0.

import type { DatasetColumn, DatasetDefinition } from './catalog.mjs';

/** Facts the source formats lack. Leave out what you do not know and read the report. */
export interface ImportContext {
  /** Keyed by Ossie dataset name or dbt semantic model name. */
  readonly datasets: Readonly<Record<string, {
    /** Physical DuckDB table in the AkiDB-A model. */
    readonly dataset?: string;
    readonly version?: number;
    readonly columns?: Readonly<Record<string, DatasetColumn>>;
    readonly grain?: readonly string[];
    readonly time_field?: string;
  }>>;
  /** Keyed by source metric name. The version defaults to 1. */
  readonly metrics: Readonly<Record<string, { readonly unit?: string; readonly version?: number }>>;
  readonly dimension_version?: number;
}
export interface ImportEntry {
  readonly kind: 'metric' | 'dimension' | 'relationship' | 'measure' | 'saved_query';
  readonly name: string;
  /** JSON pointer into the source document. */
  readonly path: string;
  readonly status: 'converted' | 'unsupported' | 'needs_input' | 'ignored';
  readonly reason?: 'AGGREGATION' | 'ATTRIBUTE' | 'CONTEXT' | 'DEPENDENCY' | 'EXPRESSION' | 'FILTER' | 'METRIC_TYPE'
    | 'NAME' | 'NULL_FILL' | 'REGISTRATION' | 'RELATIONSHIP' | 'TIME_FIELD' | 'UNUSED' | 'WINDOW';
  /** JSON pointer to the missing item in the context. */
  readonly context?: string;
  /** Converted with a known difference from the source tool, or with text left out. */
  readonly notes?: readonly ('DAY_BUCKETS' | 'DESCRIPTION_OMITTED' | 'LEAP_DAY' | 'PERIOD_END' | 'SYNONYMS_OMITTED')[];
}
export interface ImportResult {
  readonly format: 'ossie' | 'dbt';
  readonly format_version: string;
  readonly complete: boolean;
  /** Unregistered definitions to review and pass to `registerDataset`. */
  readonly drafts: readonly DatasetDefinition[];
  readonly report: readonly ImportEntry[];
}
/** Convert a parsed Ossie document or dbt semantic manifest. Opens no file, database or network. */
export function importSemanticModel(document: unknown, context: ImportContext): ImportResult;
