# AkiDB Documentation

- [AkiDB-R retrieval and deployment](../products/akidb-r/README.md)
- [AkiDB-A analytics and AX BI compatibility](../products/akidb-a/README.md)
- [AkiDB-S embedded SQL library](../products/akidb-s/README.md) and [engine evaluation](../products/akidb-s/QUALIFICATION.md)

## Get started and contribute

- [Standalone source-build quickstart](development/quickstart.md)
- [AX Fabric integration and lifecycle checks](development/fabric-integration.md)
- [Public synthetic corpus](../contracts/fixtures/adoption/README.md)
- [Contributor guide and defect workflow](../CONTRIBUTING.md)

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
