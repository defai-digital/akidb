# AkiDB

**An Apache-2.0 monorepo for retrieval, analytics, and embedded SQL.**

| Product | Purpose | Delivery direction | Status |
| --- | --- | --- | --- |
| [AkiDB-R](products/akidb-r/README.md) | Vector, lexical, and bounded graph retrieval with cited, token-budgeted context for small-to-mid-sized RAG | Container-first, from local storage on one node to SeaweedFS-backed full replicas | Existing AkiDB implementation |
| [AkiDB-A](products/akidb-a/README.md) | DuckDB enhancements for AX BI analytics | Direct package installation into the single-node AX BI runtime | Rollup package validated against the AX BI owner. Production routing is planned. |
| [AkiDB-S](products/akidb-s/README.md) | Embedded SQL with concurrent row updates and SQLite import and export | Rust library for a local application on one computer | Preview with Turso MVCC and a stock SQLite WAL option |

## Repository layout

```text
products/
  akidb-r/   Retrieval product guide and release entry points
  akidb-a/   DuckDB analytics package and AX BI compatibility tests
  akidb-s/   Embedded SQL library and engine qualification
crates/      Rust workspace for the existing retrieval runtime and tooling
sdks/        Existing retrieval clients
services/    Document ingestion services used by AkiDB-R
docs/        Architecture, support, qualification, and operations
scripts/     Repository validation, packaging, and benchmarks
```

The root Rust workspace, `akidb` command, and existing SDK import paths
are the build and integration entry points for AkiDB-R. AkiDB-A has its own
dependency-free Node package in its product directory.

## Start here

- [AkiDB-R standalone quickstart](docs/development/quickstart.md)
- [AkiDB-R distributed knowledge serving](docs/architecture/knowledge-serving.md)
- [AkiDB-A rollup API and AX BI check](products/akidb-a/README.md#usage)
- [AkiDB-S acceptance criteria](products/akidb-s/README.md#qualification)
- [Documentation index](docs/README.md)

## Validation

Run the [AkiDB-R validation commands](products/akidb-r/README.md#validation) from the
monorepo root. Run `npm --prefix products/akidb-a test` for the AkiDB-A package.
The [AX BI owner compatibility check](products/akidb-a/README.md#ax-bi-compatibility)
uses a built AX BI services checkout and a temporary DuckDB fixture.

See [CONTRIBUTING.md](CONTRIBUTING.md) and [LICENSE](LICENSE).
