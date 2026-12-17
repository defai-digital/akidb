// Licensed under the Apache License, Version 2.0.

import type { DatasetHost, RegisteredDataset } from './catalog.mjs';
import type {
  AnalysisGoalRequest, AnalysisSession, AnomalyGoalRequest, QualityGoalRequest, SessionBudget,
} from './src/analysis-contracts.mjs';

export type {
  AnalysisSession, AnomalySeries, Claim, ContributionRemainder, DataQuality, Evidence, SeasonalTrend, SessionBudget,
} from './src/analysis-contracts.mjs';

export type DiagnosisRequest = AnalysisGoalRequest & Required<Pick<AnalysisGoalRequest, 'baseline_period'>>;
export type AnomalyDiscoveryRequest = AnomalyGoalRequest;
export type QualityProfileRequest = QualityGoalRequest;

export interface DiagnosisHost extends DatasetHost {
  readonly analysis_budget?: Readonly<Partial<SessionBudget>>;
  /** Permit derived contributions from the exact, internal components of an authorized ratio_of_sums. */
  readonly allow_ratio_contributions?: boolean;
}

export interface AnalysisHandle {
  readonly id: string;
  /** Resolves to a terminal session, including typed failures and cancellation. */
  readonly result: Promise<AnalysisSession>;
  getStatus(): AnalysisSession;
  cancel(): void;
}

/** Authorize and start a deterministic analysis of an immutable snapshot. */
export function startAnalysis(model: RegisteredDataset, input: DiagnosisRequest | AnomalyDiscoveryRequest | QualityProfileRequest,
  host: DiagnosisHost): Promise<AnalysisHandle>;
