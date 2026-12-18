# ADR-0004 public summary — Maintained engine forks

**Accepted direction** · AkiDB will maintain its own forks of the four
storage and query engines it embeds: SQLite, Turso, RocksDB and DuckDB. A
defect or a measured weakness in an engine will be fixed in the fork and
shipped on AkiDB's schedule, without waiting for an upstream release. Fork
branches exist for all four engines. AkiDB-S builds Turso from its fork;
the other products still build the pinned upstream releases.
The [adoption gates](#adoption-gates) below decide when a product switches
from the pinned upstream release to the fork.

This replaces the "retain upstream DuckDB" and "exclude a database fork"
statements in [ADR-0002](0002-agentic-analytics.md) and the
[AkiDB-A requirements](../product/akidb-a-prd.md). The product boundaries in
[ADR-0001](0001-agentic-data-platform.md) and the interfaces in
[ADR-0003](0003-product-interfaces.md) are unchanged.

## Context

Each product depends on an engine it does not control.

| Product | Engine | How it is built today |
| --- | --- | --- |
| AkiDB-S | SQLite | crates.io `rusqlite` 0.44 with the bundled amalgamation |
| AkiDB-S | Turso MVCC | The Turso fork, `turso` and `turso_parser` 0.8.4 pinned to fork commit `ef77698ad70ff0938a156f874d95458049529bb0` |
| AkiDB-R | RocksDB | crates.io `rocksdb` 0.25, which builds RocksDB 11.8.1; new tables keep format version 5 so RocksDB 8.10 builds can still read them |
| AkiDB-A | DuckDB | npm `@duckdb/node-api` 2.0.0-r.1 and its platform packages |

AkiDB-S switched its Turso dependency to the fork on 2026-12-19. Before the
switch, the [fork qualification run](https://github.com/defai-digital/akidb/actions/runs/50339446681)
built and tested the fork on Ubuntu 24.04, macOS 26 and Windows Server 2025,
ran the macOS and Windows release qualification scripts, and checked that
each receipt names the fork commit. On the switch commit itself, the
[package run](https://github.com/defai-digital/akidb/actions/runs/50344653984)
passed the 0.3.0 upgrade and rollback rehearsal, the legacy-feature check
and packaging on all three platforms. The other rows are upstream registry
releases.

| Engine | Fork | Base | Contents so far |
| --- | --- | --- | --- |
| Turso | [`defai-digital/turso`](https://github.com/defai-digital/turso), branch `akidb-s/perf` | `v0.8.4`, the commit the crates.io release was built from | Upstream fixes and hot-path changes adapted to 0.8.4, each with a test or a measurement |
| SQLite | [`defai-digital/sqlite`](https://github.com/defai-digital/sqlite), branch `akidb-s/perf` | 3.55.0 | Correctness fixes and hot-path changes |
| DuckDB | `defai-digital/duckdb` (private), branch `perf/catalog-duplicate-check` | v2.0.0 | Window operator and string scan changes for partitioned run histories, measured in the [M4 recovery checks](../quality/akidb-a-agentic-m4.md) |
| RocksDB | `defai-digital/rocksdb` (private), branch `akidb-r/main` | `v11.8.1`, the release the `rocksdb` 0.25 crate bundles | Fork notes only; no patches yet |

Only the Turso fork is a product dependency. AkiDB-S's SQLite, AkiDB-R and
AkiDB-A still resolve the registry releases in the first table.

Staying on upstream releases keeps maintenance cheap, and it has two costs.
When a qualification run finds an engine defect, the only options are a
workaround in AkiDB code or a wait for an upstream release that AkiDB does
not schedule. And a release cannot promise behavior the engine does not
guarantee, so limits found in an engine become limits in the support scope.
The engines also differ in how a fix can reach them: SQLite does not take
outside patches, Turso is pre-1.0 and changes quickly, and RocksDB and
DuckDB review contributions on their own timelines.

## Decision

1. **One fork per engine, under project control.** Each fork records the
   upstream tag or commit it is based on. AkiDB products build from a pinned
   fork commit, never from a moving branch.
2. **Fix in the fork first.** An engine defect or a measured bottleneck is
   corrected in the fork and released with AkiDB. The same patch is offered
   upstream where the project accepts contributions. Acceptance upstream is
   welcome and is not a release condition.
3. **Every divergence is a tested patch.** A change to engine code needs a
   failing test or a reproducible measurement before the change, and a
   passing one after. The patch list for each fork is kept in the fork with
   the reason for each entry. Unexplained or cosmetic divergence is rejected
   because it makes the next upstream merge harder.
4. **Upstream stays a source.** Each fork takes upstream security fixes as
   they are published and rebases onto new upstream releases on a recorded
   cadence. The upstream test suite must pass on the fork after each merge.
5. **File formats stay compatible.** A fork keeps the upstream on-disk
   format and wire behavior unless a separate decision records the break,
   the migration and the rollback. Stock tools must still read a SQLite
   database or export that AkiDB-S produces.
6. **Each fork keeps its upstream license and notices.**

## Adoption gates

A product switches its dependency to the fork only when all of these hold.

- The fork builds on every platform in the
  [platform matrix](../platform/SUPPORT.md) for that product. For DuckDB
  this includes native Node.js binaries for each supported platform, because
  the upstream packages ship prebuilt.
- The product's existing release checks pass on the fork build: the
  [SQL release checks](../../products/akidb-s/GA.md) for SQLite and Turso,
  the AkiDB-R recovery and retrieval suites for RocksDB, and the
  [analytics qualification](../quality/akidb-a-1.1-rc.md) for DuckDB.
- Qualification receipts identify the engine by the fork commit. The
  analytics receipts currently accept only the locked upstream library, so
  that check has to name the fork build before a fork result counts.
- The switch is one pinned dependency change that can be reverted to the
  last qualified upstream release.

Until a fork passes these gates, the product ships the pinned upstream
release shown in the table above.

## Order of work

Adopt the forks where a fix is most likely to pay for the fork. Turso comes
first: it is the youngest engine, AkiDB-S already pins it to an exact
version, and its fork branch carries upstream fixes that the 0.8.4 release
lacks. DuckDB follows, using the profiling rule in ADR-0002 to pick the
operator worth changing. RocksDB was first upgraded from 8.10.0 to 11.8.1,
so its patches apply to a current release. SQLite is adopted last, since its
upstream test coverage is the hardest to match.

## Consequences

AkiDB can fix an engine problem in the release that found it, and can state
guarantees that depend on its own patches. In return the project owns the
security intake, the upstream merges, the cross-platform builds and the
compatibility of four large codebases. A patch that upstream later solves
differently has to be reconciled or dropped. Published measurements must
say which engine build produced them, and results from an upstream build
and a fork build must not be combined in one claim.

## Alternatives

Staying on upstream releases only was the previous position and leaves
every engine defect on an external schedule. Carrying a short-lived patch
only until upstream merges it keeps the fork small but returns to waiting
whenever upstream declines or delays a change. Replacing an engine with a
new implementation would discard the upstream test history that the forks
keep.
