# AkiDB-A analysis sessions

These source-checkout measurements extend the [M0 comparison](akidb-a-agentic-m0.md).
The published 1.1.0-rc.1 package predates these sessions. The analysis layer
uses the upstream DuckDB binding pinned in the package lock.

## Validate the three goals

Run these commands in `products/akidb-a` with Node.js 24 and the locked
dependencies installed.

```sh
npm test
npm run test:types
npm run test:duckdb
npm run test:reference
npm run test:pack
npm run check:upgrade
npm run example:diagnosis
npm run example:anomaly
npm run example:quality
```

| Goal | Expected evidence |
| --- | --- |
| `diagnose_change` | Independent period totals and grouped amounts reconcile. Top-k leaders plus a separate remainder recover each signed total, including a zero change. Ordered drill-down also checks the selected parent's totals, path and evidence at every level. |
| `discover_anomaly` | Calendar gaps retain their positions. A fixed seasonal reference detects outliers and sustained shifts. Sufficiently populated phases also support a descriptive slope. |
| `profile_quality` | The example has three baseline rows and two assessment rows. Each period lacks one calendar bucket. Total variation across regions is exactly 1/2. Only complete profile pairs appear in the evidence. |

The [reference suite](../../products/akidb-a/test/statistics-reference.test.mjs)
checks 40 nested ratio decompositions with both directions of display balancing,
24 seasonal slopes against Python rational medians and 24 distribution
comparisons against exact probability overlap. The [MCP tests](../../products/akidb-a/test/mcp.test.mjs)
exercise session ownership, cancellation, expiry, byte limits and evidence lookup.
The receipt of a completed quality report does not certify the source as healthy.
Inspect missing values, coverage and warnings before interpreting changes.

## Measure contribution ranking

Use the following commands from the repository root to extract only the old
planner sources into a fresh directory and run both versions in one process.

```sh
baseline=$(mktemp -d)
git archive c75f105bd4e93af28f1f344bb3d26483b6e043a8 products/akidb-a/src | tar -xf - -C "$baseline"
npm --prefix products/akidb-a run --silent bench:diagnosis -- \
  --baseline "$baseline/products/akidb-a" --full > "$baseline/diagnosis.json"
```

The [benchmark](../../products/akidb-a/bench/diagnosis.mjs) alternates the
execution order of the two planners. It checks each result against an independent
calculation outside the timed section. Both versions consume the same four
precomputed responses and return the same top ten claims. The candidate also
reports the net amount and size of each omitted set. For ratios this fixture
uses exactly representable eight-place contributions. Separate correctness
tests cover residual allocation.

One run of `a18e076` on Apple M5 Max, macOS arm64 and Node.js 24.16.0 used 24 warmups
and 80 measured samples per variant. Times are nearest-rank percentiles in ms.

| Metric | Groups | Prior p50 | Candidate p50 | Prior p95 | Candidate p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Count | 10 | 0.0340 | 0.0383 | 0.0448 | 0.0493 |
| Sum | 10 | 0.0348 | 0.0373 | 0.0964 | 0.0552 |
| Ratio of sums | 10 | 0.0352 | 0.0407 | 0.0662 | 0.0983 |
| Count | 10,000 | 15.1330 | 12.0005 | 24.2452 | 18.5843 |
| Sum | 10,000 | 16.3613 | 12.1770 | 17.0042 | 12.5416 |
| Ratio of sums | 10,000 | 18.1444 | 15.7803 | 21.0638 | 17.3602 |

The measured operation is the diagnosis planner from in-memory responses to
claims. The ten-group medians rose by 0.0025–0.0055 ms. At 10,000 groups the
planner avoids sorting and formatting all omitted amounts. This comparison
excludes SQL execution, I/O, SDK authorization, evidence publication and
serialization. It cannot establish a DuckDB engine speedup or an end-to-end
workflow improvement.

A second run with ordered drill-down available and disabled used the same
fixture, baseline, hardware and sampling procedure. The ratios in both
runs have no rounding corrections. This measures the default independent
breakdown. Enabling three levels requires up to four more period reads.

| Metric | Groups | Prior p50 | Candidate p50 | Prior p95 | Candidate p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Count | 10 | 0.0247 | 0.0280 | 0.0457 | 0.0462 |
| Sum | 10 | 0.0240 | 0.0255 | 0.0463 | 0.0578 |
| Ratio of sums | 10 | 0.0257 | 0.0300 | 0.0689 | 0.0548 |
| Count | 10,000 | 14.8233 | 12.2037 | 16.3962 | 13.3854 |
| Sum | 10,000 | 16.1937 | 12.3548 | 17.5828 | 13.3848 |
| Ratio of sums | 10,000 | 17.8251 | 16.3909 | 19.9986 | 18.4814 |

## Remaining gates

The benchmark exercises a narrow planner workload. The
[M2 evaluation](akidb-a-agentic-m2.md) adds task and evidence grading,
matched statistical references and noisy-series controls. Release
qualification still needs matched model workflows and 24-hour native
stability evidence on each supported platform.
