export interface CountRollupOptions {
  /** Trusted, authorized SELECT without a statement terminator. */
  sourceSql: string;
  dimensions: readonly string[];
  groupingSets: readonly (readonly string[])[];
}

/** Produce one DuckDB statement. Pass the source bindings through unchanged. */
export function compileCountRollup(options: CountRollupOptions): string;
