// Licensed under the Apache License, Version 2.0.

import type { DatasetHost, RegisteredDataset } from './catalog.mjs';
import type {
  AnalysisGoalRequest, AnalysisSession, AnomalyGoalRequest, ComparisonDesign, ComparisonGoalRequest,
  PopulationGate, QualityGoalRequest, SessionBudget,
} from './src/analysis-contracts.mjs';

export type {
  AnalysisSession, AnomalySeries, Claim, ComparisonDesign, ComparisonGoalRequest, ContributionRemainder, DataQuality,
  Evidence, PopulationGate, PopulationSummary, SeasonalTrend, SessionBudget, VerifiedComparison,
} from './src/analysis-contracts.mjs';

export type DiagnosisRequest = AnalysisGoalRequest & Required<Pick<AnalysisGoalRequest, 'baseline_period'>>;
export type AnomalyDiscoveryRequest = AnomalyGoalRequest;
export type QualityProfileRequest = QualityGoalRequest;

export interface DiagnosisHost extends DatasetHost {
  readonly analysis_budget?: Readonly<Partial<SessionBudget>>;
  /** Permit derived contributions from the exact, internal components of an authorized ratio_of_sums. */
  readonly allow_ratio_contributions?: boolean;
  /** Attest independent sampling and freeze the family before reading observations. */
  readonly comparison_design?: ComparisonDesign;
  /** Require a minimum number of authorized rows per bucket before diagnosis or anomaly detection. */
  readonly population_gate?: PopulationGate;
}

export interface AnalysisHandle {
  readonly id: string;
  /** Resolves to a terminal session, including typed failures and cancellation. */
  readonly result: Promise<AnalysisSession>;
  getStatus(): AnalysisSession;
  cancel(): void;
}

/** Authorize and start a deterministic analysis of an immutable snapshot. */
export function startAnalysis(model: RegisteredDataset,
  input: DiagnosisRequest | AnomalyDiscoveryRequest | QualityProfileRequest | ComparisonGoalRequest,
  host: DiagnosisHost): Promise<AnalysisHandle>;
