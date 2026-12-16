// Licensed under the Apache License, Version 2.0.

import type { DatasetHost, RegisteredDataset } from './catalog.mjs';
import type { AnalysisGoalRequest, AnalysisSession, SessionBudget } from './src/analysis-contracts.mjs';

export type { AnalysisSession, Claim, Evidence, SessionBudget } from './src/analysis-contracts.mjs';

export type DiagnosisRequest = AnalysisGoalRequest & Required<Pick<AnalysisGoalRequest, 'baseline_period'>>;

export interface DiagnosisHost extends DatasetHost {
  readonly analysis_budget?: Readonly<Partial<SessionBudget>>;
}

export interface AnalysisHandle {
  readonly id: string;
  /** Resolves to a terminal session, including typed failures and cancellation. */
  readonly result: Promise<AnalysisSession>;
  getStatus(): AnalysisSession;
  cancel(): void;
}

/** Authorize and start a deterministic diagnosis of an immutable snapshot. */
export function startAnalysis(model: RegisteredDataset, input: DiagnosisRequest, host: DiagnosisHost): Promise<AnalysisHandle>;
