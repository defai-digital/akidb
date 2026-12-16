// Licensed under the Apache License, Version 2.0.

import type { DatasetGrant, RegisteredDataset } from 'akidb-a';
import {
  validateAnalysisRequest, validateAnalysisSession, type AnalysisGoalRequest, type AnalysisSession, type Claim,
} from '../../src/analysis-contracts.mjs';

declare const dataset: RegisteredDataset;
const goal: AnalysisGoalRequest = {
  goal: 'diagnose_change', dataset: 'orders', metric: 'sales',
  period: { start: '2026-11-01', end_exclusive: '2026-12-01' }, allowed_dimensions: ['region'],
};
declare const catalogGrant: DatasetGrant;
validateAnalysisRequest(goal, catalogGrant);
const request = validateAnalysisRequest(goal, {
  dataset, metrics: ['sales'], dimensions: ['region'],
  budget: { max_rows: 100, max_bytes: 65_536, timeout_ms: 5000 },
  snapshot: { id: 'snapshot', observed_at: '2026-12-01T00:00:00Z', complete: true },
});

const session: AnalysisSession = validateAnalysisSession({
  session_id: 'session', status: 'queued', budget_usage: { queries: 0, elapsed_ms: 0, depth: 0 },
}, request);

if (session.status === 'completed') {
  const delta: string | undefined = session.result.claims[0]?.delta;
  void delta;
}
declare const claim: Claim;
// @ts-expect-error Exact amounts are not JavaScript numbers.
const unsafe: Claim = { ...claim, delta: 9007199254740992 };
void unsafe;
// @ts-expect-error A cancelled record cannot expose draft results.
const cancelled: AnalysisSession = { ...session, status: 'cancelled', error: 'CANCELLED', result: {} };
void cancelled;
