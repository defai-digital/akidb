// Licensed under the Apache License, Version 2.0.

import {
  compareGroups, comparePeriods, correlate, detectAnomalies, explainChange,
  type AnomalyResult, type PooledAnomalyResult, type ChangeExplanationResult, type CorrelationResult, type GroupContrast,
  type PeriodComparisonRequest, type PeriodComparisonResult,
} from 'akidb-a';

const calendar = {
  timezone: 'America/New_York', bucket: 'day', lag: 'year', window: 2,
  start: '2026-01-02', end_exclusive: '2026-01-04',
} as const;
const at = '2026-01-02T12:00:00-05:00';
const input = {
  ...calendar, aggregation: 'ratio_of_sums', observations: [{ at, numerator: 1, denominator: 3 }],
} as const satisfies PeriodComparisonRequest;
const periods: PeriodComparisonResult = comparePeriods(input);
const trend: number | null = periods.rows[1].moving_average;
// @ts-expect-error ratios need numerator and denominator
comparePeriods({ ...calendar, aggregation: 'ratio_of_sums', observations: [{ at, value: 3 }] });
// @ts-expect-error callers must narrow absent baselines
const difference: number = periods.rows[0].difference;

const samples = [1, 2, 3, null, 7, 8] as const;
const detection: AnomalyResult = detectAnomalies({ baseline: samples, values: [null, 7, 9] });
const direction: 'up' | 'down' = detection.changes[0].direction;
const pooled: PooledAnomalyResult = detectAnomalies({
  method: 'seasonal_pooled_t', baseline: samples, values: [7], point_alpha: 0.01,
});
const pooledMean: number | null = pooled.phases[0].mean;
// @ts-expect-error the pooled method derives its cutoff from baseline degrees of freedom
detectAnomalies({ method: 'seasonal_pooled_t', baseline: samples, values: [7], threshold: 3 });
// @ts-expect-error point_alpha cannot silently select a different method
detectAnomalies({ baseline: samples, values: [7], point_alpha: 0.01 });
// @ts-expect-error missing readings are null
detectAnomalies({ baseline: samples, values: [undefined] });

const totals = { dimensions: ['model'], before_total: '1', after_total: '2',
  rows: [{ key: [null], before: '1', after: '2' }] } as const;
const change: ChangeExplanationResult = explainChange({ ...totals, aggregation: 'count' });
const exact: string = change.contributions[0].difference;
// @ts-expect-error nonadditive measures require a different decomposition
explainChange({ ...totals, aggregation: 'mean' });
// @ts-expect-error counts are integers
explainChange({ ...totals, aggregation: 'count', scale: 2 });
// @ts-expect-error additive totals are decimal strings
explainChange({ ...totals, aggregation: 'sum', before_total: 1 });

const correlation: CorrelationResult = correlate({ method: 'spearman', x: samples, y: samples });
const interpretation: 'association' = correlation.interpretation;
// @ts-expect-error no automatic conversion of strings to numbers
correlate({ method: 'pearson', x: samples, y: ['1'] });

const groups = [{ name: 'a', values: samples }, { name: 'b', values: [2, 4, 5] }] as const;
const contrast: GroupContrast = compareGroups({ design: 'independent', groups }).contrasts[0];
const interval: readonly [number, number] | null = contrast.confidence_interval;
// @ts-expect-error paired samples need a different test
compareGroups({ design: 'paired', groups });
