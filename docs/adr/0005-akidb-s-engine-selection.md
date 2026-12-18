# ADR-0005 — AkiDB-S engine selection

**Accepted decision for 1.x** · Recommend SQLite WAL for new applications.
Select managed Turso MVCC explicitly when application measurements show a
benefit from concurrent independent-row transactions.

## Context

The [1.0 support contract](../../products/akidb-s/GA.md) covers both embedded
engines, two distinct on-disk formats and their public Rust APIs. SQLite WAL
is mature, provides native referential constraints and supports direct access
with stock SQLite tools. AkiDB-R already consumes the SQLite-only build.
Registered snapshot interfaces read a standalone SQLite copy. MVCC backup
verification also uses SQLite to audit foreign keys on a private copy.

Turso 0.8.4 supports concurrent independent-row transactions under snapshot
isolation. Managed main-schema foreign keys and cross-row decisions require
writer reservation. Native foreign-key gaps require additional managed
validation and checks before backup publication. MVCC thus provides a
specialized capability with a different file format and recovery path.

The [native engine evaluation](../../products/akidb-s/QUALIFICATION.md#workloads)
demonstrated a concurrency benefit on a small independent-row workload, and
the later managed batch comparison measured Turso against its own previous
build. Use the [application-path comparison](../../products/akidb-s/QUALIFICATION.md#application-path-engine-comparison)
to decide whether the managed API benefits an actual workload.

## Decision

1. New general-purpose Rust consumers request `default-features = false` and
   `features = ["bundled"]`, using `akidb_s::open` to provision and
   `akidb_s::open_existing` to reopen a SQLite file. Store task transitions,
   checkpoints, audit events and pending delivery records in short,
   atomic transactions. Reserve the writer before decisions spanning rows.
   Under in-process write contention, measure host-side writer admission
   alongside direct SQLite lock contention.
2. Applications with a demonstrated independent-row concurrency requirement
   explicitly enable `mvcc` alongside `bundled` and use `Database::open`
   and `Database::open_existing`. Use managed sessions. Main-schema foreign
   keys serialize managed writers. Every writer participating in a cross-row
   invariant must select the immediate policy before reading. Keep native
   driver operations within engine tooling. For sustained write workloads,
   reuse a managed session per worker when the host can safely retry complete
   transactions and reconnect discarded sessions. Use the batch convenience
   API when its admission queue and automatic retries meet latency and
   reliability requirements.
3. The Node.js binding remains an MVCC preview and explicitly builds with
   both features. Snapshot tools can be built with SQLite and `interfaces`;
   enable `mvcc` to verify or restore native MVCC backups.
4. Preserve both APIs, default Cargo features, driver types, legacy feature
   alias, file formats and transaction policy behavior throughout 1.x.
   Each application's engine choice is explicit at provisioning time.
5. Treat import and export as snapshot migration to a fresh path. Quiesce
   writes for a migration cutover, verify row counts, integrity, foreign
   keys and the application schema against the source, and switch the host
   only after verification. Retain the pre-cutover native backup and journals.
   Reconcile writes and external effects that occurred after that checkpoint
   before rolling back. Test the wrong-engine path against recovery files.

## Future compatibility decision

For the next major release, evaluate making `bundled` the sole default Cargo
feature. Changing the default in 1.x would remove the `Database` API from
existing applications that rely on it. The explicit dependency selection
above prepares consumers independently of that future release.

Reconsider MVCC's role after measuring representative task-claim and audit
transactions with actual schema constraints, contention, tail latency and
retries on each supported platform. Review downstream MVCC usage, including
Node, and qualify the complete export, migration and rollback paths. An
engine removal requires a separate major-version decision and verified
migration for the supported file formats. The maintained-fork adoption gates
in [ADR-0004](0004-maintained-engine-forks.md) also apply to the optional
engine.

## Consequences

New SQLite applications avoid building the optional Turso dependency tree.
MVCC applications retain their managed concurrency and native backup support.
The project continues qualifying both engines during 1.x and gains a common
application workload for comparing their operational trade-offs.
