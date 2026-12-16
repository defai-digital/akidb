// Licensed under the Apache License, Version 2.0.

import {
  analyze, profileDataset, registerDataset, verifyRunEvidence, createAnalyticsRuntime,
  type AnalysisRequest, type DatasetDefinition, type DatasetHost,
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
