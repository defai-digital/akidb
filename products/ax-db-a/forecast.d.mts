// Licensed under the Apache License, Version 2.0.

export type ForecastMethod = 'naive' | 'seasonal_naive' | 'drift' | 'seasonal_mean';
export type ForecastCoverage = 0.8 | 0.9 | 0.95;

export interface ForecastRequest {
  /** Equally spaced finite observations; preserve gaps as null. */
  readonly values: readonly (number | null)[];
  /** Integer steps ahead to score, 1–366. Defaults to 1. */
  readonly horizon?: number;
  /** Integer seasonal period, 1–366. Defaults to 1. */
  readonly season_length?: number;
  /** Baselines to compare. Seasonal methods require season_length >= 2. */
  readonly methods?: readonly ForecastMethod[];
  /** First training window length. Defaults to max(2 * season_length, 8). */
  readonly min_train?: number;
  readonly interval?: Readonly<{ coverage: ForecastCoverage }>;
}

export interface ForecastStepScore {
  readonly step: number;
  readonly n: number;
  readonly mae: number | null;
  readonly rmse: number | null;
  readonly mase: number | null;
}

export interface ForecastInterval {
  readonly step: number;
  readonly point: number | null;
  readonly lower: number | null;
  readonly upper: number | null;
}

export interface ForecastIntervalCoverage {
  readonly step: number;
  readonly n: number;
  readonly observed: number | null;
}

export interface ForecastMethodReport {
  readonly name: ForecastMethod;
  readonly steps: readonly ForecastStepScore[];
  readonly mean_mase: number | null;
  readonly forecast: readonly ForecastInterval[];
  readonly interval_coverage: readonly ForecastIntervalCoverage[];
}

export interface ForecastBacktestResult {
  readonly version: 1;
  readonly method: 'rolling_origin_backtest';
  readonly horizon: number;
  readonly season_length: number;
  readonly origins: number;
  readonly coverage: ForecastCoverage;
  readonly methods: readonly ForecastMethodReport[];
  readonly best: Readonly<{ name: ForecastMethod; mean_mase: number | null }> | null;
  readonly leakage_check: 'passed';
  readonly warnings: readonly string[];
  readonly interpretation: 'association';
}

/** Compare rolling-origin forecasts against naive and seasonal baselines. */
export function backtestForecast(request: ForecastRequest): ForecastBacktestResult;
