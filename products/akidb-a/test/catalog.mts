// Licensed under the Apache License, Version 2.0.

import {
  adviseRollups, analyze, buildRollup, importSemanticModel, profileDataset, registerDataset, verifyRunEvidence, createAnalyticsRuntime,
  type AnalysisRequest, type DatasetDefinition, type RollupHost, type DatasetHost,
  type EvidenceHost, type EvidenceRequest,
} from 'akidb-a';

const model = {
  dataset: 'orders', version: 1,
  columns: {
    workspace_id: { type: 'VARCHAR', nullable: false },
    order_id: { type: 'BIGINT', nullable: false },
    amount: { type: 'DECIMAL(12,2)', nullable: false, unit: 'USD' },
  },
  grain: ['workspace_id', 'order_id'],
  metrics: { sales: { version: 1, aggregation: 'sum', column: 'amount', unit: 'USD' } },
  dimensions: { price: { version: 1, column: 'amount' } },
} as const satisfies DatasetDefinition;
const dataset = registerDataset(model);
const plan = { dataset: 'orders', version: 1, mode: 'exact',
  budget: { timeout_ms: 1000, max_rows: 20 },
  filters: [{ dimension: 'price', op: 'gt', value: '10.00' }] } as const;
const request = { ...plan, metrics: ['sales'], group_by: ['price'],
  top_k: { metric: 'sales', limit: 3 } } satisfies AnalysisRequest;

declare const host: DatasetHost;
const advice = adviseRollups(dataset, {
  workload: [{ id: 'example', request, executions: 1, raw_us: 100, rollup_us: {} }],
  candidates: [], budget: { max_bytes: 0, max_build_us: 0 },
});
const chosen: string | null = advice.routes[0].rollup;
// @ts-expect-error Advice is immutable.
advice.routes[0].read_us = 0;
const runtime = createAnalyticsRuntime({ max_concurrent: 2 });
const result = await analyze(dataset, request, runtime.host(host));
const price: string | null = result.rows[0].price;
// @ts-expect-error No caller values in returned filters.
const confidential = result.plan.filters[0].value;
// @ts-expect-error A plain definition is not a trusted registration.
await analyze(model, request, host);
// @ts-expect-error Catalog properties are immutable.
dataset.columns.amount.nullable = true;
// @ts-expect-error Big integer and decimal filters must use strings.
await analyze(dataset, { ...request, filters: [{ dimension: 'price', op: 'gt', value: 1 }] }, host);
const profile = await profileDataset(dataset, { ...plan, field: 'price' }, host);
const median: string | undefined = profile.profile.quantiles?.p50;

declare const proof: EvidenceRequest;
declare const verifier: EvidenceHost;
const checked = await verifyRunEvidence(proof, verifier);
const source: 'facts' = checked.observations[0].source;
const drift: string = checked.gap_ns;
// @ts-expect-error Independent source times cannot meet a common cutoff.
await verifyRunEvidence({ ...proof, common_cutoff: true }, verifier);
// @ts-expect-error No document text or bytes reach the caller.
const document = checked.references[0].document;

const composite = {
  ...model, time_field: 'placed_at',
  columns: { ...model.columns, placed_at: { type: 'DATE', nullable: false } },
  dimensions: { day: { version: 1, column: 'placed_at', bucket: 'day', description: 'Order day' } },
  metrics: {
    ...model.metrics,
    share: { version: 1, aggregation: 'ratio', unit: 'fraction', numerator: { aggregation: 'sum', column: 'amount' },
      denominator: { aggregation: 'count' }, synonyms: ['rate'] },
    prior: { version: 1, aggregation: 'prior_period', unit: 'USD', base: { metric: 'sales', version: 1 },
      offset: { unit: 'bucket', count: 1 } },
    month: { version: 1, aggregation: 'cumulative', unit: 'USD', base: { metric: 'sales', version: 1 },
      window: { to_date: 'month' } },
    change: { version: 1, aggregation: 'derived', unit: 'USD', expression: { op: 'subtract',
      left: { metric: 'sales', version: 1 }, right: { metric: 'prior', version: 1 } } },
  },
  rollups: { daily: { version: 1, dimensions: ['day'], metrics: ['sales'] } },
} as const satisfies DatasetDefinition;
// @ts-expect-error A window is either to-date or trailing.
({ version: 1, aggregation: 'cumulative', unit: 'USD', base: { metric: 'sales', version: 1 }, window: {} }) satisfies
  DatasetDefinition['metrics'][string];
declare const builder: RollupHost;
const receipt = await buildRollup(registerDataset(composite), { rollup: 'daily',
  budget: { max_rows: 1000, timeout_ms: 1000 } }, builder);
const stored: number = receipt.rows;
const accelerated = result.acceleration;
if (accelerated?.rollup === null) accelerated.reason satisfies string;
// @ts-expect-error Reads that only serve queries cannot build.
await buildRollup(dataset, { rollup: 'daily', budget: { max_rows: 1, timeout_ms: 1 } }, host);
const drafts: readonly DatasetDefinition[] = importSemanticModel(JSON.parse('{}'), { datasets: {}, metrics: {} }).drafts;
