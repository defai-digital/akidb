// Licensed under the Apache License, Version 2.0.

// Fresh-process helper for test/analysis-receipt.test.mjs.
import { readFileSync } from 'node:fs';
import { importAnalysisReceipt, replayAnalysis } from 'akidb-a';
import { common, model, policy } from './catalog.mjs';

const [recordPath, keyPath] = process.argv.slice(2);
const record = JSON.parse(readFileSync(recordPath, 'utf8'));
const key = readFileSync(keyPath);
const goal = {
  goal: 'diagnose_change', dataset: model.dataset, metric: 'sales', allowed_dimensions: ['region'],
  period: common.period, baseline_period: { start: '2026-10-01', end_exclusive: common.period.start },
};
const grant = {
  ...policy, dataset: model,
  snapshot: { ...policy.snapshot, coverage: { start: goal.baseline_period.start, end_exclusive: goal.period.end_exclusive } },
  reuse: { principal_id: 'example-reader', policy_version: 'policy1', source_version: 'source1', data_revision: 'v1' },
};
const owner = {
  retain_for_replay: true,
  authorize(plan) {
    const after = plan.period.start === goal.period.start;
    return { ...grant, read: async () => [{
      valid_source: true, valid_grain: true, valid_relationships: true, output_rows: 1n, level_id: 0n,
      m0_0: after ? '4.20' : '2.10', ...(plan.group_by.length && { d0: 'east' }),
    }] };
  },
};

const session = importAnalysisReceipt(model, record, { key });
const replay = await (await replayAnalysis(model, session, owner)).result;
console.log(JSON.stringify({
  status: replay.status,
  error: replay.error,
  result_fingerprint: replay.result?.manifest.result_fingerprint,
  replay_of: replay.result?.manifest.replay_of,
}));
