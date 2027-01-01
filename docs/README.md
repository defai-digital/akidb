# AX DB Documentation

Formerly AkiDB. See [command names and compatibility](platform/INSTALL.md#ax-db-commands).

Choose the component that owns the data you need. Applications connect the
components today. The engines do not call each other.

![Three databases. The application calls AX DB-S, AX DB-R, and AX DB-A. AX DB-S chooses SQLite WAL or Turso MVCC and keeps the live file in that process. AX DB-R stores in RocksDB. AX DB-A sends SQL to DuckDB. No line joins the columns. v2.6.3 can serve a pinned S snapshot or named A metrics on loopback. Each listener opens only its own file.](images/three-systems.svg)

Our [product requirements](product/agentic-data-platform.md)
and [architecture decision](adr/0001-agentic-data-platform.md) describe the
planned unified experience, including task recovery and audit.

| I want to | Start here |
| --- | --- |
| Save task state and commit related changes together | [AX DB-S embedded SQL for Rust](../products/ax-db-s/README.md) |
| Return cited knowledge to an agent | [AX DB-R retrieval](../products/ax-db-r/README.md) and [first context pack](development/quickstart.md) |
| Evaluate a versioned memory ledger | [AX DB-R Memory developer preview](development/authoritative-memory-preview.md) |
| Count outcomes over an authorized data set | [AX DB-A DuckDB rollups](../products/ax-db-a/README.md) |
| Report success rates and profile runs from a snapshot | [AX DB-A run SDK](development/ax-db-a-runs.md) and [local example](../products/ax-db-a/examples/agent-runs.mjs) |
| Define metrics or query an orders snapshot | [Dataset and CLI tutorial](development/ax-db-a-catalog.md) |
| Try an installed chart client and check compatibility | [Chart starter and integration limits](development/ax-db-a-charts.md) |
| Compare periods, detect unusual values or quantify a change | [Statistical methods and limitations](development/ax-db-a-statistics.md) |
| Diagnose a change or score a seasonal series | [Analysis session](images/analysis-workflow.svg), [statistics](development/ax-db-a-statistics.md#profile-and-assess-an-authorized-series), and [MCP tools](development/ax-db-a-mcp.md) |
| Let an agent query named metrics without SQL | [AX DB-A MCP server](development/ax-db-a-mcp.md) |
| Serve named metrics or a pinned snapshot read | [Command and service interfaces](development/product-interfaces.md) |
| Use verified knowledge with an outcome report | [Local AX DB-S, AX DB-R and AX DB-A example](development/ax-db-a-runs.md#5-check-a-report-across-the-three-components) |

## Get started and contribute

- [Packages, platforms and test coverage](platform/SUPPORT.md)
- [Install a release](platform/INSTALL.md)
- [AX Fabric integration and lifecycle checks](development/fabric-integration.md)
- [Public synthetic corpus](../contracts/fixtures/adoption/README.md)
- [Contributor guide and defect workflow](../CONTRIBUTING.md)

## AX DB-S embedded SQL

Embed SQL in one process with multiple local connections. The package
has its own Cargo workspace, lockfile and qualification results.
The [architecture diagram](images/ax-db-s-architecture.svg) shows the library
choosing SQLite WAL or Turso MVCC. Live writes stay in the embedding process.
The 1.2.1 source can also serve registered reads of a pinned SQLite snapshot
over the CLI, MCP, and loopback gRPC. That listener does not open the live
file and does not call the other products.
[AX DB v2.6.3](https://github.com/defai-digital/ax-db/releases/tag/v2.6.3)
includes AX DB-S 1.2.1 source and three native diagnostics packages.

| Task | Guide |
| --- | --- |
| Review the 1.0 contract, platform evidence and remaining checks | [Release plan](../products/ax-db-s/GA.md) |
| Download a 1.2.1 SQL test utility for Windows, macOS or Linux | [Platforms and downloads](../products/ax-db-s/README.md#platform-coverage) |
| Choose SQLite WAL or Turso MVCC and run the examples | [Install and run](../products/ax-db-s/README.md#install-and-run) |
| Call the managed MVCC API from Node.js 26+ | [Preview binding](../products/ax-db-s/README.md#nodejs-binding-preview). Closing the database waits for admitted work. |
| Move from a native Turso connection to a managed session | [Upgrading from 0.2.1](../products/ax-db-s/README.md#upgrading-from-021) |
| Rehearse an upgrade and restore the previous release's backup | [Upgrading from 0.3.0](../products/ax-db-s/README.md#upgrading-from-030) |
| Measure foreign key checks when batching unrelated updates | [Transaction costs in 0.4.0-dev.1](../products/ax-db-s/QUALIFICATION.md#managed-foreign-keys-in-040-dev1) |
| Measure throughput and tail latency for contended immediate batches | [Managed immediate batch workload](../products/ax-db-s/QUALIFICATION.md#managed-immediate-batches) |
| Handle conflicts, foreign keys, and transaction rollback | [Transactions and isolation](../products/ax-db-s/README.md#transactions-and-isolation) |
| Convert files, verify backups and restore a snapshot | [Migration and recovery](../products/ax-db-s/README.md#migration-and-recovery) |
| Serve registered reads of a pinned snapshot | [CLI, MCP, and gRPC](development/product-interfaces.md#ax-db-s) |
| Reopen an MVCC database after an interrupted checkpoint | [Keep the main file and both journals together](../products/ax-db-s/README.md#interrupted-checkpoints) |
| Run concurrent readers, writers and live restores | [Sustained load checks](../products/ax-db-s/GA.md#sustained-load) |
| Review Apple Silicon results, limits, and reproduction steps | [macOS qualification](../products/ax-db-s/MACOS.md) |
| Build and verify SQLite WAL and Turso MVCC on Windows 11 x64 | [Windows qualification](../products/ax-db-s/WINDOWS.md) |
| Compare the four SQL engines originally evaluated | [Engine evaluation](../products/ax-db-s/QUALIFICATION.md) |

## AX DB-R design and status

| Area | Status | Canonical document |
| --- | --- | --- |
| Writable standalone server | Local RocksDB on Apple Silicon or Ubuntu AMD64. Docker images target Linux AMD64. | [Platform support](platform/SUPPORT.md) |
| Immutable single-node generation serving | Opt-in preview | [Immutable Generation Serving](development/generation-serving-preview.md) |
| PostgreSQL-led full replicas | Three replicas on Ubuntu AMD64, measured at 100,000 vectors of 768 dimensions | [Knowledge serving](architecture/knowledge-serving.md), [qualification](quality/linux-amd64-knowledge-cell-qualification.md) |
| Multi-shard coordinator | Fans queries out to independent shards. Each shard owns its data. | [Ansible deployment](../deploy/ansible/README.md) |
| Native GraphRAG | Bounded expansion inside one server. An expired search returns no partial pack. Another seed error sets `degraded_mode`. Only active chunks fill a result slot. MMR and grouping run when the request asks. A repair can keep valid graph links and checks stale references against canonical records. | [Server architecture](images/system-block.svg), [query workflow](images/query-workflow.svg), [plan](development/native-graphrag-plan.md) |

## AX DB-A analytics

AX DB v2.6.3 includes an [installable SDK and local CLI](../products/ax-db-a/README.md#installation)
and a [chart starter](development/ax-db-a-charts.md#download-a-tested-starter).
**AX DB-A 1.1.0-rc.4** retains the count compiler shipped in v2.3.0.
The [architecture diagram](images/ax-db-a-architecture.svg) shows the SDK
sending read-only SQL to DuckDB. DuckDB does not open the other two engines.
The candidate adds diagnosis sessions, seasonal discovery, a bounded
Theil–Sen trend, population gates, claim graphs and replay. `akidb-a serve`
exposes the same named metrics on loopback gRPC. See the
[analysis session](images/analysis-workflow.svg) and the
[analytics interface](development/product-interfaces.md#ax-db-a).

| Topic | Guide |
| --- | --- |
| Declare grain, metrics, dimensions, permissions and joins | [Catalog and CLI](development/ax-db-a-catalog.md) |
| Resolve retries and verify citations | [Run metrics](development/ax-db-a-runs.md) |
| Interpret estimates and precision | [Statistics](development/ax-db-a-statistics.md) |
| Limit queueing, manage a cache and rehearse rollback | [Runtime](development/ax-db-a-runtime.md) |
| Publish updates and rebuild after a gap | [Incremental refresh](development/ax-db-a-refresh.md) |
| Ask for named metrics over MCP | [MCP server](development/ax-db-a-mcp.md) |
| Serve named metrics on loopback | [Analytics gRPC](development/product-interfaces.md#ax-db-a) |
| Import a dbt or Ossie draft | [Semantic import](development/ax-db-a-import.md) |
| Answer from stored totals on a larger table | [Optional rollups](development/ax-db-a-rollups.md) |
| Compare the pinned agentic baseline | [M0 measurements](quality/ax-db-a-agentic-m0.md) |
| Check session results and contribution ranking cost | [M1 validation](quality/ax-db-a-agentic-m1.md) |
| Grade frozen answers, evidence, and noisy controls | [M2 preview results](quality/ax-db-a-verified-preview.md), [protocol and limitations](quality/ax-db-a-agentic-m2.md) |
| Verify AX DB-A 1.1.0 qualification | [Qualification](quality/ax-db-a-1.1-rc.md), [duration checks](development/ax-db-a-soak.md) |
| Compare measurements | [Count baseline](quality/ax-db-a-counts.md), [uncached overhead](quality/ax-db-a-overhead.md), [SF1 and SF10](quality/ax-db-a-tpch.md) |

The [Agentic Analytics Engine PRD](product/ax-db-a-prd.md) covers semantic
metrics, cross-engine evidence, exploratory statistics, performance and
typed tools. [ADR-0002](adr/0002-agentic-analytics.md) explains how the
analysis plan uses the existing DuckDB owner.

## Design

- [Architecture decisions](adr/README.md)
- [AX DB-R knowledge-serving architecture](architecture/knowledge-serving.md)
- [Immutable Generation Serving](development/generation-serving-preview.md)
- [Native GraphRAG Productization Plan](development/native-graphrag-plan.md)

## Qualification and evidence

- [4-hour release checks for AX DB-A, AX DB-S and AX DB-R](runbooks/release-soak.md)
- [Ubuntu AMD64 Knowledge-Cell Qualification](quality/linux-amd64-knowledge-cell-qualification.md)
- [Vector Quality Gates](quality/vector-quality.md)
- [Feature QA Matrix](quality/feature-qa-matrix.md)
- [Correctness KPI Gate](quality/correctness-kpi.md)
- [One-Mac Benchmark](quality/one-mac-benchmark.md)

### Experimental and historical evidence

- [Market-aligned ANN and competitor benchmark methodology](quality/market-readiness-qualification.md)
- [Linux AMD64 Authoritative Memory Qualification](quality/linux-amd64-authoritative-memory-qualification.md)
- [Four-Mac Cell Validation](quality/four-mac-cell-validation.md)
- [Four-Mac Evidence Manifest](quality/four-mac-evidence-manifest.md)

## Operations

- [Operations Runbook](runbooks/operations.md)
- [Knowledge-Serving Cell Runbook](runbooks/knowledge-serving.md)
- [Incident Response](runbooks/incident-response.md)
- [Ansible Deployment](../deploy/ansible/README.md)
- [Security Review](security/SECURITY_REVIEW.md)
- [Ingestion Orchestrator](services/ingestion-orchestrator/)

## Development notes

- [Agent Configs](development/AGENT_CONFIGS.md)
