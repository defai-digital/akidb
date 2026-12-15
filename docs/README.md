# AkiDB Documentation

- [AkiDB-R retrieval and deployment](../products/akidb-r/README.md)
- [AkiDB-A analytics and AX BI compatibility](../products/akidb-a/README.md)
- [AkiDB-S embedded SQL for Rust](../products/akidb-s/README.md)

## Get started and contribute

- [AkiDB-R standalone source-build quickstart](development/quickstart.md)
- [AX Fabric integration and lifecycle checks](development/fabric-integration.md)
- [Public synthetic corpus](../contracts/fixtures/adoption/README.md)
- [Contributor guide and defect workflow](../CONTRIBUTING.md)

## AkiDB-S embedded SQL

Embed SQL in one process with multiple local connections. The package
has its own Cargo workspace, lockfile and qualification results. This
checkout contains AkiDB-S 1.0.0. Downloads for AkiDB v2.3.0 contain
AkiDB-S 0.3.0 Public Beta.

| Task | Guide |
| --- | --- |
| Review the 1.0 contract, platform evidence and remaining checks | [Release plan](../products/akidb-s/GA.md) |
| Download a 0.3.0 SQL test utility for Windows, macOS or Linux | [Platforms and downloads](../products/akidb-s/README.md#platform-coverage) |
| Choose SQLite WAL or Turso MVCC and run the examples | [Install and run](../products/akidb-s/README.md#install-and-run) |
| Move from a native Turso connection to a managed session | [Upgrading from 0.2.1](../products/akidb-s/README.md#upgrading-from-021) |
| Rehearse an upgrade and restore the previous release's backup | [Upgrading from 0.3.0](../products/akidb-s/README.md#upgrading-from-030) |
| Measure foreign key checks when batching unrelated updates | [Transaction costs in 0.4.0-dev.1](../products/akidb-s/QUALIFICATION.md#managed-foreign-keys-in-040-dev1) |
| Handle conflicts, foreign keys, and transaction rollback | [Transactions and isolation](../products/akidb-s/README.md#transactions-and-isolation) |
| Convert files, verify backups and restore a snapshot | [Migration and recovery](../products/akidb-s/README.md#migration-and-recovery) |
| Reopen an MVCC database after an interrupted checkpoint | [Keep the main file and both journals together](../products/akidb-s/README.md#interrupted-checkpoints) |
| Run concurrent readers, writers and live restores | [Sustained load checks](../products/akidb-s/GA.md#sustained-load) |
| Review Apple Silicon results, limits, and reproduction steps | [macOS qualification](../products/akidb-s/MACOS.md) |
| Build and verify SQLite WAL and Turso MVCC on Windows 11 x64 | [Windows qualification](../products/akidb-s/WINDOWS.md) |
| Compare the four SQL engines originally evaluated | [Engine evaluation](../products/akidb-s/QUALIFICATION.md) |

## AkiDB-R design and status

| Area | Status | Canonical document |
| --- | --- | --- |
| Target deployments | Single user: Mac Studio or AMD64 PC. Enterprise: Mac Studio cluster target or AMD64 cloud cluster. Also supported: Mac Mini/MacBook standalone | [Platform Support](platform/SUPPORT.md) |
| Mutable standalone server | Primary supported profile for single-user targets | [Platform Support](platform/SUPPORT.md) |
| Immutable single-node generation serving | Opt-in preview | [Immutable Generation Serving](development/generation-serving-preview.md) |
| PostgreSQL-led full-replica knowledge cell | Implemented; Ubuntu AMD64 qualified for a bounded envelope; Mac Studio cluster is an intended enterprise path | [Agentic Knowledge-Serving Architecture](architecture/knowledge-serving.md), [Ubuntu AMD64 qualification](quality/linux-amd64-knowledge-cell-qualification.md) |
| Multi-shard coordinator | Capacity / fan-out path; optional multi-coordinator entrypoint HA; not shard data replication | [Ansible deployment](../deploy/ansible/README.md) |
| Native GraphRAG | Shipped as bounded retrieval graph, not a general graph DB | [Native GraphRAG Plan](development/native-graphrag-plan.md) |

> Detailed product requirements and Architecture Decision Records live in the
> local-only `internal/` planning directory. The public architecture and
> qualification documents record released capabilities.

## Design

- [Platform Support](platform/SUPPORT.md)
- [Installing releases](platform/INSTALL.md)
- [Agentic Knowledge-Serving Architecture](architecture/knowledge-serving.md)
- [Immutable Generation Serving](development/generation-serving-preview.md)
- [Native GraphRAG Productization Plan](development/native-graphrag-plan.md)
- [ADR index](adr/README.md)

## Qualification and evidence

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
- [Authoritative Memory Developer Preview](development/authoritative-memory-preview.md)
