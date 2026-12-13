# AkiDB-S

AkiDB-S is the single-computer embedded SQL research track. Its goal is
row-level concurrent write transactions with crash durability and a declared
SQLite SQL, file-format, API, and tooling compatibility profile.

The target delivery is a directly installed library for a local application.
The first release will declare its supported runtime and the scope of SQLite
tool compatibility.

## Qualification

- Start with multiple writer connections in one process. Cross-process access
  on the same host requires its own compatibility and recovery evidence.
- Establish a stock SQLite WAL baseline. Compare SQLite BEGIN CONCURRENT,
  HC-tree, and Turso under disjoint-key, hot-key, and mixed read/write
  workloads at comparable durability settings.
- Verify isolation and conflict behavior, recovery of acknowledged commits,
  backup and restore, and SQLite tool interoperability before selecting an
  engine. Record the supported runtime and on-disk format independently.

The first milestone is evidence for an engine decision. The package,
storage format, and compatibility guarantees will follow that decision.
