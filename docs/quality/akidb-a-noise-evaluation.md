# AkiDB-A noisy seasonal detection evaluation

## Fixed-history prediction on the held-out series (report v3)

On 21 December 2026 the opt-in `seasonal_pooled_t` method reached
**87.83% precision and 86.23% recall** across the low and medium noise
conditions. The [meter requirements](../product/akidb-a-prd.md) apply to
the combined set of effects at least four noise standard deviations above
or below the baseline. Individual conditions still vary. In particular,
medium noise with 12 historical values per phase reached 64.38% recall.

Run `node bench/noise-evaluation.mjs --require-targets` in
`products/akidb-a`. The command checks both targets and rejects a smoke
run. The report uses the public [SDK method](../development/akidb-a-statistics.md#pooled-seasonal-prediction)
with a two-sided point risk of 0.0027, a shift cutoff of 2, a three-slot
confirmation window and a zero absolute floor. The method estimates one
mean per phase and a shared standard deviation from historical residuals.
A Student t prediction interval accounts for uncertainty in both estimates.
Each reading is tested against that fixed history. Assessment values, event
labels and the injected noise scale never enter the estimates.

The original design SHA-256 remains
`fb85d033763e7c8ea8da0dacaa02cefc75c6936d7fbfdc31450a3473726d5c37`.
Report v3 identifies the six unchanged MAD controls plus the new candidate
separately by SHA-256
`de54a3ce3d17747bc9d41a5150be2e5bb64343b9c0c5b26d8e19f515e01f91c9`.
Only the development split was used for method selection. The existing
rule selected the new candidate at 87.03% precision and 86.52% recall.
The holdout was evaluated once for that choice. On Node.js 24.18.0 there
were 400 trials per condition and 14,400 series per split, with 28,800
distinct hashes. The sales and meter fixtures, coverage checks and default
MAD behavior in analysis sessions are unchanged.

| Noise | History per phase | TP | FP | FN | Precision | Recall | False alarms per 100 null slots |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Low | 12 | 1,600 | 169 | 0 | 90.45% | 100% | 0.216 |
| Low | 48 | 1,600 | 184 | 0 | 89.69% | 100% | 0.255 |
| Medium | 12 | 1,030 | 178 | 570 | 85.26% | 64.38% | 0.253 |
| Medium | 48 | 1,289 | 234 | 311 | 84.64% | 80.56% | 0.320 |
| **In scope** | — | **5,519** | **765** | **881** | **87.83%** | **86.23%** | **0.261** |
| High, reported only | 12 | 177 | 234 | 1,423 | 43.07% | 11.06% | 0.331 |
| High, reported only | 48 | 257 | 213 | 1,343 | 54.68% | 16.06% | 0.240 |

Across all three noise levels precision was 83.08% and recall was 62.01%.
The separate shift evaluation uses 800 labeled shifts per row. Onset rates
include all trials. Delay is the average number of slots between the true
onset and confirmation among matched trials.

| Noise | History per phase | Matched | Exact onset | Within one slot | Mean delay |
| --- | ---: | ---: | ---: | ---: | ---: |
| Low | 12 | 799 | 96.00% | 99.50% | 1.96 |
| Low | 48 | 800 | 98.50% | 99.75% | 1.98 |
| Medium | 12 | 787 | 86.63% | 91.88% | 2.17 |
| Medium | 48 | 797 | 89.38% | 93.75% | 2.15 |
| High | 12 | 293 | 15.75% | 23.13% | 3.02 |
| High | 48 | 242 | 11.50% | 18.75% | 3.19 |

This synthetic evaluation assumes independent, approximately Gaussian noise
of constant variance. Changes in variance, outliers in history, quantization
or a different event prevalence can alter performance. See the earlier
[unequal-noise experiment](akidb-a-agentic-m2.md#pooling-equally-noisy-seasonal-phases).
Passing this check alone does not qualify a stable release.

## Previous MAD evaluation (report v2)

**Synthetic development evaluation** · On 19 December 2026 the meter targets
were limited to effects of at least four noise standard deviations, as the
[upper bound](#upper-bound-for-any-detector) below requires. On the held-out
series within that scope, the selected setting met the 85% point precision
target and **missed** the 80% point recall target.

This is a synthetic evaluation of the existing seasonal MAD detector through
the public `detectAnomalies` export. It does not change the release sales or
meter fixtures, their labels, the detector, its defaults, or the coverage
gate. Development data selected one candidate; the holdout split never
influenced that choice.

| Meter target from the [PRD](../product/akidb-a-prd.md), effects ≥ 4σ | Held-out result | Result |
| --- | ---: | --- |
| Point precision at least 85% | 86.65% | Met |
| Point recall at least 80% | 60.55% | Not met |

### Target scope (report v2)

The v2 run applied the targets to the low and medium noise
levels, where the 800-cent spike is 10 and 4 standard deviations. The high
level, where the spike is 2 standard deviations, is still reported but does
not count toward the targets. Selection maximizes in-scope development
recall at in-scope precision of at least 85%. It chose `threshold-5.5`,
with 86.24% precision and 61.39% recall on development. The generation
design and its SHA-256 are unchanged.

| Noise | History per phase | TP | FP | FN | Precision | Recall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| low | 12 | 1,581 | 286 | 19 | 84.68% | 98.81% |
| low | 48 | 1,598 | 2 | 2 | 99.88% | 99.88% |
| medium | 12 | 469 | 308 | 1,131 | 60.36% | 29.31% |
| medium | 48 | 227 | 1 | 1,373 | 99.56% | 14.19% |
| **In scope** | — | **3,875** | **597** | **2,525** | **86.65%** | **60.55%** |
| high (reported only) | 12 | 95 | 330 | 1,505 | 22.35% | 5.94% |
| high (reported only) | 48 | 6 | 3 | 1,594 | 66.67% | 0.38% |

Across all noise levels the same setting gives 81.04% precision and 41.42%
recall. In-scope false alarms were 0.210 per 100 null observations.

The oracle reaches about 92% recall in scope, so the remaining gap belongs
to the detector. Its threshold is fixed in units of an estimated MAD. With
12 values per phase the MAD estimate varies widely: a threshold low enough
for 4-sigma spikes flags ordinary values in the short histories, and a
threshold high enough to suppress them misses most 4-sigma spikes in the
long histories. A development-only probe that sets the cutoff from the
sample size, so that each point has the Gaussian false alarm rate of a
known-noise test, reached 86.8% precision and 69.2% recall in scope at a
nominal 3 sigma. It recovers about half the gap. With 12 values per phase,
4-sigma spikes at the medium level still reach only 20% recall at 70%
precision. Reaching 80% recall also needs longer histories or a detector
that pools dispersion across phases. The probe is not part of the SDK and
was not run on the holdout.

## Report v1: all noise levels

The rest of this page records the first run, before the scope decision. It
applied the targets to every noise level and selected `threshold-6`.

## Command and environment

For the historical generator and MAD-only candidates, see
[the baseline harness](https://github.com/defai-digital/akidb/blob/12a255f914e399407f35ec660d7d76f7cb08a93f/products/akidb-a/bench/noise-evaluation.mjs).
Run inside `products/akidb-a`.

```sh
node bench/noise-evaluation.mjs
```

The equivalent package script is `npm run bench:noise`. Use `--smoke` for the
bounded 4-trial configuration used by the test suite.

- Node.js: `v26.15.0`
- Design version: `akidb-a-noise-evaluation-v1`
- Design SHA-256: `fb85d033763e7c8ea8da0dacaa02cefc75c6936d7fbfdc31450a3473726d5c37`
- Trials per condition and split: 400
- Full run duration: about 2.0 seconds, so the trial count was not reduced
- Development seed: `0x51ab3c7d`; holdout seed: `0x7c9e2f41`
- Disjointness check: 14,400 development series and 14,400 holdout series;
  28,800 distinct series hashes; 0 shared hashes

The frozen design generates synthetic daily meter series in integer cents with
seasons {1, 7}, history per phase {12, 48}, noise levels {low, medium, high}
with noise standard deviation at 0.1, 0.25 and 0.5 times the injected
800-cent effect, and null, isolated-spike and sustained-shift events. The
assessment window has 48 slots; sustained shifts start at slot 18 and last 6
slots. The seed rule is recorded in the design object. Point precision,
recall and false alarms use null and spike series; sustained shifts are
reported separately with onset exact, onset within one slot, and confirmation
delay in slots from the labeled onset.

## Selected candidate

Candidates were evaluated on the development split only. Selection maximizes
development point recall subject to development point precision at or above
85%. The selected candidate is `threshold-6`:

```json
{ "name": "threshold-6", "threshold": 6, "shift_threshold": 2, "change_window": 3, "minimum_deviation": 0 }
```

Its development point precision was 85.94% and its development point recall
was 39.22%. The default threshold (3.5) reached 48.83% precision on
development and did not qualify. The full development candidate grid was:

| Candidate | Development TP | Development FP | Development FN | Precision | Recall |
| --- | ---: | ---: | ---: | ---: | ---: |
| default (threshold 3.5) | 5,892 | 6,174 | 3,708 | 48.83% | 61.38% |
| threshold 2.5 | 7,268 | 21,771 | 2,332 | 25.03% | 75.71% |
| threshold 4.5 | 4,725 | 2,147 | 4,875 | 68.76% | 49.22% |
| threshold 5.5 | 4,008 | 923 | 5,592 | 81.28% | 41.75% |
| threshold 6 (selected) | 3,765 | 616 | 5,835 | 85.94% | 39.22% |
| threshold 6.5 | 3,568 | 425 | 6,032 | 89.36% | 37.17% |

## Development tables

Selected candidate `threshold-6`, development split. Each cell has 400 trials
per season, history, noise and event condition (2,400 series per cell).

| Noise | History per phase | Point TP | Point FP | Point FN | Precision | Recall | False alarms per 100 null obs | Shift matched | Onset exact | Onset within 1 | Confirmation delay (slots) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| low | 12 | 1,547 | 207 | 53 | 88.20% | 96.69% | 0.221 | 800/800 | 93.13% | 99.63% | 1.927 |
| low | 48 | 1,596 | 1 | 4 | 99.94% | 99.75% | 0.000 | 800/800 | 97.38% | 99.88% | 1.972 |
| medium | 12 | 415 | 208 | 1,185 | 66.61% | 25.94% | 0.258 | 781/800 | 83.63% | 91.50% | 2.132 |
| medium | 48 | 150 | 1 | 1,450 | 99.34% | 9.38% | 0.003 | 798/800 | 87.75% | 92.50% | 2.160 |
| high | 12 | 54 | 198 | 1,546 | 21.43% | 3.38% | 0.281 | 349/800 | 18.88% | 30.00% | 2.897 |
| high | 48 | 3 | 1 | 1,597 | 75.00% | 0.19% | 0.003 | 270/800 | 13.75% | 21.25% | 3.096 |
| **Overall** | — | **3,765** | **616** | **5,835** | **85.94%** | **39.22%** | **0.128** | **3,798/4,800** | **65.75%** | **72.46%** | **2.200** |

## Holdout tables

Selected candidate `threshold-6`, holdout split. The holdout was evaluated
once after development selection; it did not affect the choice.

| Noise | History per phase | Point TP | Point FP | Point FN | Precision | Recall | False alarms per 100 null obs | Shift matched | Onset exact | Onset within 1 | Confirmation delay (slots) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| low | 12 | 1,550 | 192 | 50 | 88.98% | 96.88% | 0.271 | 798/800 | 93.88% | 99.25% | 1.936 |
| low | 48 | 1,594 | 1 | 6 | 99.94% | 99.63% | 0.003 | 800/800 | 98.25% | 100.00% | 1.982 |
| medium | 12 | 361 | 213 | 1,239 | 62.89% | 22.56% | 0.315 | 779/800 | 84.00% | 91.38% | 2.103 |
| medium | 48 | 131 | 0 | 1,469 | 100.00% | 8.19% | 0.000 | 793/800 | 88.75% | 93.75% | 2.119 |
| high | 12 | 71 | 200 | 1,529 | 26.20% | 4.44% | 0.227 | 375/800 | 22.88% | 31.25% | 2.901 |
| high | 48 | 2 | 0 | 1,598 | 100.00% | 0.13% | 0.000 | 281/800 | 13.63% | 22.25% | 3.149 |
| **Overall** | — | **3,709** | **606** | **5,891** | **85.96%** | **38.64%** | **0.136** | **3,826/4,800** | **66.90%** | **72.98%** | **2.201** |

Confirmation delay is the mean number of slots from the labeled shift onset
to the detector's confirmed slot over matched shifts. On the holdout split,
the selected candidate matched 3,826 of 4,800 shifts, found the exact onset in
66.90% and an onset within one slot in 72.98%.

## Interpretation

Precision reached the 85% meter target on the holdout split only at the cost of
low recall: raising the point threshold to 6 cut false positives and raised
precision to 85.96%, but held-out point recall fell to 38.64%. The default
threshold had higher recall but much lower precision. Low noise and longer
history (48 samples per phase) perform well; high noise and 12 samples per
phase are the limiting cells. Sustained-shift detection is separate: onset
exact was 66.90% and onset within one slot was 72.98% on holdout.

This report is a synthetic measurement. It does not alter the release sales or
meter fixtures, their labels, the detector, its defaults, or the release gates.

## Upper bound for any detector

Run `npm run bench:noise-bound` in `products/akidb-a`. It computes the best
result an oracle could reach on this design. The oracle knows each series'
true level and noise. It flags a point when the absolute difference from the
level, divided by the noise standard deviation, exceeds a cutoff. A detector
that estimates the level and the noise from history cannot do better.

The 800-cent spike is 10, 4 or 2 noise standard deviations at the low, medium
and high levels. Each pair of null and spike series contributes 2 labeled
spikes and 94 negative slots.

| Oracle | Precision | Recall |
| --- | ---: | ---: |
| One cutoff for all levels (3.03) | 85.20% | 66.18% |
| Best cutoff at the low level alone | ≥85% | ≈100% |
| Best cutoff at the medium level alone | ≥85% | 85.31% |
| Best cutoff at the high level alone | ≥85% | 3.29% |

With a separate oracle cutoff for each level, the pooled recall at 85%
precision is still about 68%. No method can meet 80% recall at 85% precision
on this design. The limit comes from the 2-sigma spikes: a single point that
deviates by two noise standard deviations cannot be told apart from ordinary
noise often enough. Without the high-noise level, the oracle meets both
targets. Meeting the meter target therefore needs a decision on the target,
not a better threshold. Options are a minimum effect size relative to the
noise, separate targets by noise level, or a recall target set from this
bound.
