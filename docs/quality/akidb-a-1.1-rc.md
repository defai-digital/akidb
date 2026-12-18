# AkiDB-A 1.1 qualification

## 1.1.0-rc.4

[AkiDB v2.6.3](https://github.com/defai-digital/akidb/releases/tag/v2.6.3)
bounds rollup commit waits and evidence checks, preserves driver errors
from failed commits, and improves MCP shutdown when a client stops reading.
The stable promotion requirements below apply to this candidate.

## 1.1.0-rc.3

[AkiDB v2.6.2](https://github.com/defai-digital/akidb/releases/tag/v2.6.2)
adds bounded two-branch diagnosis. The [DuckDB tests](../../products/akidb-a/test/drilldown-duckdb.test.mjs)
exercise reconciliation and partial results for both branches. The
[replay tests](../../products/akidb-a/test/replay-duckdb.test.mjs) cover stored
evidence, and the [compatibility tests](../../products/akidb-a/test/upgrade-compatibility.test.mjs)
cover upgrade and rollback. The stable promotion requirements below apply
to this candidate.

## 1.1.0-rc.2

[AkiDB v2.6.1](https://github.com/defai-digital/akidb/releases/tag/v2.6.1)
includes bounded analysis sessions, seasonal trend discovery, population
gates, claim verification and replay, and loopback gRPC. See the
[verified preview results and limits](akidb-a-verified-preview.md) and the
[upgrade and rollback test](../../products/akidb-a/test/upgrade-compatibility.test.mjs).
Release CI verifies the installed CLI, SDK, MCP, gRPC and chart starter.

## 1.1.0-rc.1

The [AkiDB v2.5.0 release](https://github.com/defai-digital/akidb/releases/tag/v2.5.0)
distributes the AkiDB-A SDK, CLI and chart starter. The release assets include
checksums, a package receipt with the source commit and SDK digest, and a
development dependency inventory. Node.js 24 or later is required.

### Changes and evidence

| Change | Evidence |
| --- | --- |
| Filtered ratios, derived metrics and time windows | [DuckDB tests](../../products/akidb-a/test/metrics-duckdb.test.mjs) and an [independent Python reference](../../products/akidb-a/test/support/metrics-reference.py) cover decimals, dimensions, missing dates and prior periods. |
| Reusable snapshot checks | [DuckDB tests](../../products/akidb-a/test/snapshot-checks.test.mjs) cover scope, revisions and failed checks. The [benchmark](akidb-a-acceleration.md) recorded a 67–92% p95 reduction at one and five million facts. |
| Optional stored rollups | DuckDB tests compare fact and rollup answers. With runtime caching enabled, builds still execute in a host transaction and do not populate the result cache. Rollups missed the one-million-row p95 target and require explicit configuration. |
| Named-metric MCP server and model import | [MCP tests](../../products/akidb-a/test/mcp.test.mjs) cover structured requests and authorization. [Import tests](../../products/akidb-a/test/import.test.mjs) cover supported dbt and Ossie definitions. Imports produce drafts for review before registration. |

The release workflow verifies the installable package and a fresh chart
starter. The AkiDB-A CI jobs exercise the direct route on Apple Silicon,
Ubuntu AMD64 and Windows x64.

## Stable promotion

Stable promotion requires matching
[native 24-hour reports](../development/akidb-a-soak.md) for Apple Silicon,
Ubuntu AMD64 and Windows x64, tied to the candidate's SDK and driver digests.
The current [stable packaging procedure](../development/akidb-a-soak.md#bind-a-stable-release-to-its-reports)
records all three report hashes. See the [local qualification report](akidb-a-agentic-m4.md#current-sdk-and-release-checks)
for the latest smoke, rollback and package results.
The release CI smoke checks are shorter. Review [the release criteria](../product/akidb-a-prd.md#10-proposed-qualification-and-performance-targets)
and [the previous candidate's rollback procedure](akidb-a-rc.md#promotion-and-rollback)
before changing an application's route.
