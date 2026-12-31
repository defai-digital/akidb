// Licensed under the Apache License, Version 2.0.

// Upper bound on point detection for the noise evaluation design. An oracle
// that knows each series' true level and noise flags a point when
// |x - level| / sigma exceeds a cutoff. No detector that must estimate the
// level and noise from history can do better. The bound uses the design's
// own effect, noise levels and label counts.

import { isEntry } from './entry.mjs';
import { noiseEvaluationDesign } from './noise-evaluation.mjs';

// Standard normal CDF via the Abramowitz-Stegun 7.1.26 erf approximation
// (absolute error below 1.5e-7).
function phi(x) {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const erf = 1 - t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 +
    t * (-1.453152027 + t * 1.061405429)))) * Math.exp(-z * z);
  return x >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

const rates = (k, c) => ({ tpr: phi(k - c) + phi(-k - c), fpr: 2 * phi(-c) });

export function oracleBound(design = noiseEvaluationDesign) {
  const { assessment_slots: slots, spikes, noise_levels: levels, criteria } = design;
  // Per noise level, one null series and one spike series contribute equally.
  const positives = spikes.length;
  const negatives = slots + (slots - spikes.length);
  const multiples = levels.map(level => 1 / level.sigma_effect_multiple);
  const cutoffs = Array.from({ length: 1001 }, (_, i) => i / 100);
  const pooled = cutoffs.map(c => {
    let tp = 0;
    let fp = 0;
    for (const k of multiples) {
      const { tpr, fpr } = rates(k, c);
      tp += positives * tpr;
      fp += negatives * fpr;
    }
    return { cutoff: c, precision: tp / (tp + fp), recall: tp / (positives * multiples.length) };
  });
  const feasible = pooled.filter(row => row.precision >= criteria.precision);
  const shared = feasible.reduce((best, row) => (!best || row.recall > best.recall ? row : best), null);
  const perLevel = levels.map((level, index) => {
    const k = multiples[index];
    const rows = cutoffs.map(c => {
      const { tpr, fpr } = rates(k, c);
      const tp = positives * tpr;
      return { cutoff: c, precision: tp / (tp + negatives * fpr), recall: tpr };
    }).filter(row => row.precision >= criteria.precision);
    const best = rows.reduce((top, row) => (!top || row.recall > top.recall ? row : top), null);
    return { noise: level.name, spike_sigmas: k, best_recall_at_precision: best?.recall ?? 0, cutoff: best?.cutoff ?? null };
  });
  return {
    design_version: design.version,
    precision_floor: criteria.precision,
    recall_target: criteria.recall,
    shared_cutoff: shared,
    per_level: perLevel,
    recall_target_reachable: (shared?.recall ?? 0) >= criteria.recall,
  };
}

if (isEntry(import.meta)) console.log(JSON.stringify(oracleBound(), null, 2));
