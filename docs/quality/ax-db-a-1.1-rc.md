# AX DB-A release qualification

## 3.0.0 stable SDK

Version 3.0.0 aligns the SDK with AX DB-R and AX DB-S. It uses the
[original four-hour results](../platform/SUPPORT.md#four-hour-native-qualification)
below. The 1.1.0 measurements precede the version change. The 3.0.0
[package receipt](https://github.com/defai-digital/ax-db/releases/download/v3.0.0/ax-db-a-3.0.0.receipt.json)
identifies the measured version in `native_duration_basis` and gives
the installed 3.0.0 SDK its own digest.

## 1.1.0 stable SDK with the macOS 27 minimum

On 2 January 2027 UTC, the SDK from [revision f38bd10](https://github.com/defai-digital/ax-db/commit/f38bd1020ed36c31220131e0fc1baa80c851b076)
completed four uninterrupted hours on each native target. Each run
completed 240 probes and 240 reopens with zero runtime failures.

| Native host | Original report | Workload waves |
| --- | --- | ---: |
| macOS 27.3.1 on Apple M4 Pro | [darwin-arm64](evidence/akidb-a/1.1.0/darwin-arm64.json) | 140,041 |
| Ubuntu 24.04.5 AMD64 | [linux-x64](evidence/akidb-a/1.1.0/linux-x64.json) | 141,983 |
| Windows Server 2025 x64 | [win32-x64](evidence/akidb-a/1.1.0/win32-x64.json) | 135,518 |

The [stable package check](../development/ax-db-a-soak.md#bind-a-stable-release-to-its-reports)
matched the installed SDK to all three reports. Its SHA-256 digest was
`1f02f823121b4a13ebab8ceea601a11c436a521ae7dc1a28f2655033f98efad7`.
The chart starter returned USD 90.10 from three paid orders. The full
[holdout evaluation](ax-db-a-noise-evaluation.md) measured 87.83% precision
and 86.23% recall for effects of at least four noise standard deviations.

## 1.1.0 stable SDK before the macOS 27 minimum

The change to macOS 27 affected the SDK and qualification inputs.
The following reports apply only to the earlier revision.

On 1 January 2027, [revision e9fe205](https://github.com/defai-digital/ax-db/commit/e9fe205725d7cc06333ea50ac5c29de6dfef2441)
passed the [four-hour native matrix](https://github.com/defai-digital/ax-db/actions/runs/53157483387).
Each original report covers 240 probes with zero runtime failures.
The SDK digest is `71f98688965f6efc69d5c39607fff8daefef91d418d9c7aa87b6bd1b7369459f`.

| Native host | Report | Workload waves |
| --- | --- | ---: |
| macOS 26.7.3 on Apple Silicon | [darwin-arm64](evidence/archive/47828f4/akidb-a/1.1.0/darwin-arm64.json) | 134,420 |
| Ubuntu 24.04.5 AMD64 | [linux-x64](evidence/archive/47828f4/akidb-a/1.1.0/linux-x64.json) | 142,083 |
| Windows Server 2025 x64 | [win32-x64](evidence/archive/47828f4/akidb-a/1.1.0/win32-x64.json) | 136,204 |

The full [holdout evaluation](ax-db-a-noise-evaluation.md) measured 87.83%
precision and 86.23% recall for effects of at least four noise standard
deviations. The [macOS DuckDB job](https://github.com/defai-digital/ax-db/actions/runs/53157483887/job/164610274157)
initially failed in `metrics-duckdb.test.mjs` without an assertion message.
The [rerun](https://github.com/defai-digital/ax-db/actions/runs/53157483887/job/164658956895)
passed on the same revision. The cause remains unknown.

Run the [stable package check](../development/ax-db-a-soak.md#bind-a-stable-release-to-its-reports)
to verify the three reports against the installed SDK. The [platform release](../runbooks/release-soak.md)
requires eight original reports. At SDK qualification, seven were available.
The [AX DB-S matrix](https://github.com/defai-digital/ax-db/actions/runs/53155718517)
and [AX DB-R Ubuntu run](https://github.com/defai-digital/ax-db/actions/runs/53155721220)
used ancestor `2b4b4a4` with unchanged qualification inputs for both products.
AX DB-R still needed a macOS 26 report on M2 or newer. The v2.6.3 downloads
contain 1.1.0-rc.4.

## 1.1.0-rc.4

[AkiDB v2.6.3](https://github.com/defai-digital/ax-db/releases/tag/v2.6.3)
bounds rollup commit waits and evidence checks, preserves driver errors
from failed commits, and improves MCP shutdown when a client stops reading.
The stable promotion requirements below apply to this candidate.

## 1.1.0-rc.3

[AkiDB v2.6.2](https://github.com/defai-digital/ax-db/releases/tag/v2.6.2)
adds bounded two-branch diagnosis. The [DuckDB tests](../../products/ax-db-a/test/drilldown-duckdb.test.mjs)
exercise reconciliation and partial results for both branches. The
[replay tests](../../products/ax-db-a/test/replay-duckdb.test.mjs) cover stored
evidence, and the [compatibility tests](../../products/ax-db-a/test/upgrade-compatibility.test.mjs)
cover upgrade and rollback. The stable promotion requirements below apply
to this candidate.

## 1.1.0-rc.2

[AkiDB v2.6.1](https://github.com/defai-digital/ax-db/releases/tag/v2.6.1)
includes bounded analysis sessions, seasonal trend discovery, population
gates, claim verification and replay, and loopback gRPC. See the
[verified preview results and limits](ax-db-a-verified-preview.md) and the
[upgrade and rollback test](../../products/ax-db-a/test/upgrade-compatibility.test.mjs).
Release CI verifies the installed CLI, SDK, MCP, gRPC and chart starter.

## 1.1.0-rc.1

The [AkiDB v2.5.0 release](https://github.com/defai-digital/ax-db/releases/tag/v2.5.0)
distributes the AkiDB-A SDK, CLI and chart starter. The release assets include
checksums, a package receipt with the source commit and SDK digest, and a
development dependency inventory. Node.js 26 or later is required.

### Changes and evidence

| Change | Evidence |
| --- | --- |
| Filtered ratios, derived metrics and time windows | [DuckDB tests](../../products/ax-db-a/test/metrics-duckdb.test.mjs) and an [independent Python reference](../../products/ax-db-a/test/support/metrics-reference.py) cover decimals, dimensions, missing dates and prior periods. |
| Reusable snapshot checks | [DuckDB tests](../../products/ax-db-a/test/snapshot-checks.test.mjs) cover scope, revisions and failed checks. The [benchmark](ax-db-a-acceleration.md) recorded a 67–92% p95 reduction at one and five million facts. |
| Optional stored rollups | DuckDB tests compare fact and rollup answers. With runtime caching enabled, builds still execute in a host transaction and do not populate the result cache. Rollups missed the one-million-row p95 target and require explicit configuration. |
| Named-metric MCP server and model import | [MCP tests](../../products/ax-db-a/test/mcp.test.mjs) cover structured requests and authorization. [Import tests](../../products/ax-db-a/test/import.test.mjs) cover supported dbt and Ossie definitions. Imports produce drafts for review before registration. |

The release workflow verifies the installable package and a fresh chart
starter. The AkiDB-A CI jobs exercise the direct route on Apple Silicon,
Ubuntu AMD64 and Windows x64.

## Stable promotion

Stable promotion requires matching
[native 4-hour reports](../development/ax-db-a-soak.md) for Apple Silicon,
Ubuntu AMD64 and Windows x64, tied to the candidate's SDK and driver digests.
The current [stable packaging procedure](../development/ax-db-a-soak.md#bind-a-stable-release-to-its-reports)
records all three report hashes. See the [local qualification report](ax-db-a-agentic-m4.md#current-sdk-and-release-checks)
for the latest smoke, rollback and package results.
The release CI smoke checks are shorter. Review [the release criteria](../product/ax-db-a-prd.md#10-proposed-qualification-and-performance-targets)
and [the previous candidate's rollback procedure](ax-db-a-rc.md#promotion-and-rollback)
before changing an application's route.
