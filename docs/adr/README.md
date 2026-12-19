# Architecture Decision Records

These public summaries distinguish the accepted architecture from proposed
integration work. The [platform matrix](../platform/SUPPORT.md) records
which deployments have been tested.

| Decision | Scope |
| --- | --- |
| [ADR-0001 · One platform with independent data owners](0001-agentic-data-platform.md) | AkiDB-S, AkiDB-R and AkiDB-A keep independent commit and recovery boundaries. The shared task protocol is proposed; its AkiDB-S slice is in preview as `akidb_s::tasks`. |
| [ADR-0002 · Agentic analytics over DuckDB](0002-agentic-analytics.md) | Keep execution in the host. Plan semantic metrics, governed analysis and source evidence in AkiDB-A. |
| [ADR-0003 · Product command and service boundaries](0003-product-interfaces.md) | Use versioned analytics and snapshot contracts with one data owner and policy per service. |
| [ADR-0004 · Maintained engine forks](0004-maintained-engine-forks.md) | Direction: maintain forks of SQLite, Turso, RocksDB and DuckDB and fix engine defects there. Fork branches exist for all four engines. AkiDB-S builds Turso from its fork; other engines stay on pinned upstream releases until a fork passes its adoption gates. |
| [ADR-0005 · AkiDB-S engine selection](0005-akidb-s-engine-selection.md) | SQLite WAL is the recommended application engine. Explicitly select managed Turso MVCC for workloads that demonstrate a concurrency benefit. |
| [ADR-0006 · Cross-component task SDK and recovery manifest](0006-cross-component-task-sdk.md) | Accepted; implementation in progress. A delivery envelope with idempotent adapters for AkiDB-R and AkiDB-A, a recovery generation kept outside AkiDB-S backups, and an authenticated recovery manifest. |
| [Knowledge publication and replica recovery](../architecture/knowledge-serving.md) | AkiDB-R rebuilds replicas from immutable SeaweedFS artifacts. PostgreSQL controls activation and progress. |

See the [product requirements](../product/agentic-data-platform.md) for the
first planned workflow and its acceptance criteria.
