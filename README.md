# AkiDB

**Cited context for AI agents, DuckDB analytics for AX BI, and embedded SQL for Rust applications.**

[AkiDB v2.3.0](https://github.com/defai-digital/akidb/releases/tag/v2.3.0)
introduces **AkiDB-S 0.3.0 Public Beta** with managed Rust sessions,
transaction guards and foreign key checks on writes and backups.
It ships SQL diagnostics for Windows, macOS and Linux, the AkiDB-R command
line tools and the AkiDB-A rollup package. All three share an Apache-2.0
license.

[Choose a product](#choose-a-product) · [Try AkiDB-R](#try-akidb-r) · [Try AkiDB-S](#try-akidb-s) · [Releases](https://github.com/defai-digital/akidb/releases) · [Documentation](docs/README.md)

## Choose a product

| Product | What it does | Deployment and status |
| --- | --- | --- |
| [AkiDB-R](products/akidb-r/README.md) | Combines vector, keyword, and bounded graph retrieval for small-to-mid-sized RAG workloads. | [Docker on Linux AMD64](docs/platform/SUPPORT.md#delivery-and-deployment-matrix). Native archives for Apple Silicon and Ubuntu AMD64. |
| [AkiDB-A](products/akidb-a/README.md) | Generates DuckDB SQL for detail counts, subtotals, and totals in one query. | Single-node Node.js package. The AX BI owner compatibility test passed. Production routing is planned. |
| [AkiDB-S](products/akidb-s/README.md) | Embeds transactional SQL in one application process. Choose Turso MVCC for concurrent writers or SQLite WAL for direct file compatibility. | [0.3.0 Public Beta](products/akidb-s/README.md#platform-coverage) for Windows x64, Apple Silicon and Ubuntu AMD64. |

## Try AkiDB-R

Use the [installer](docs/platform/INSTALL.md) or build from source. Index
the public fixture using the [quickstart](docs/development/quickstart.md).
Run this query from the root of the repository or the extracted
macOS or Linux platform archive.

```bash
akidb pack "Cedar service health endpoint" --retrieval-mode bm25 \
  --verify-sources-under contracts/fixtures/adoption/documents --json
```

The fixture returns a passage from
[`runbook.md`](contracts/fixtures/adoption/documents/runbook.md) with the
health endpoint's port **7410**, a source URI, byte offsets, and a verified
source status. The server exposes the same context pack through gRPC and
the MCP `pack` tool.

## Try AkiDB-S

**Embed SQL in a Rust app.** Download the [0.3.0 source package](https://github.com/defai-digital/akidb/releases/download/v2.3.0/akidb-s-0.3.0-source.tar.gz)
and use `akidb-s-0.3.0/` as a Cargo path dependency. The
[Rust guide](products/akidb-s/README.md#install-and-run) includes examples
for both engines and [Windows build instructions](products/akidb-s/WINDOWS.md).

**Try the engines without compiling.** Choose a [diagnostics ZIP](products/akidb-s/README.md#platform-coverage)
for Windows x64, macOS arm64 or Ubuntu AMD64. Verify its checksum and
follow `RUN.md` to exercise disposable databases and inspect recovery results.

**Upgrading from 0.2.1.** The Turso backend now uses
[managed sessions](products/akidb-s/README.md#upgrading-from-021).
`connect()` now checks transaction control and selects the write mode
at each transaction. Backups check foreign keys before publication.
Back up the database before changing versions. On databases with foreign keys,
managed writers serialize and immediate checks can scan child tables after
each write. [Measure this cost](products/akidb-s/QUALIFICATION.md#managed-foreign-keys-in-030)
with application data.

**Testing the next release.** The [0.4.0-dev.1 source](products/akidb-s/README.md#testing-the-development-build)
on `main` reduces repeated checks within a transaction and includes a
two-version upgrade and rollback test. The downloads above contain 0.3.0.

**Run the engine probes.**
With Rust, a C compiler, libclang, and the `sqlite3` command available, run
the probes from the repository root or a platform archive containing
`products/`. Each uses a temporary database and prints JSON. No server
or account is required.

```sh
manifest=products/akidb-s/Cargo.toml
cargo run --locked --manifest-path "$manifest" --example qualification -- sqlite probe
cargo run --locked --manifest-path "$manifest" --example qualification -- turso probe
```

Stock `sqlite3` can read the SQLite database directly. To read Turso data
with that tool, call `export_sqlite` and open the resulting snapshot.
Keep each database on private local storage. Review the
[transaction and file guidance](products/akidb-s/README.md#transactions-and-isolation)
before storing application data.

## Deploy AkiDB-R

- **One node.** Start with local persistent storage for the writable server.
  See the [platform and installation guide](docs/platform/SUPPORT.md).
- **Distributed serving.** Serve immutable knowledge generations from
  independent local replicas. SeaweedFS holds the generation artifacts,
  and PostgreSQL coordinates publication and replica progress. See the
  [knowledge-serving architecture](docs/architecture/knowledge-serving.md)
  and [AX Fabric integration guide](docs/development/fabric-integration.md).

## Validation

- **AkiDB-R** has [retrieval tests and benchmarks](products/akidb-r/README.md#validation).
- **AkiDB-A** can be tested with `npm --prefix products/akidb-a test` or the
  [AX BI owner compatibility check](products/akidb-a/README.md#ax-bi-compatibility).
- **AkiDB-S** uses a [separate Cargo workspace](products/akidb-s/README.md#qualification).
  See the [platform coverage](products/akidb-s/README.md#platform-coverage)
  for Windows, macOS and Linux.

<details>
<summary>Repository layout</summary>

```text
products/
  akidb-r/   Retrieval guide and release entry points
  akidb-a/   DuckDB package and AX BI compatibility tests
  akidb-s/   Embedded SQL library and engine qualification
crates/      Rust workspace for the retrieval runtime and tooling
sdks/        Python and TypeScript retrieval clients
services/    Document ingestion services
docs/        Architecture, support, qualification, and operations
scripts/     Validation, packaging, and benchmarks
```

The root Rust workspace, `akidb` command, and existing SDK import paths
are the AkiDB-R build and integration entry points.

</details>

[Contributing](CONTRIBUTING.md) · [Issue tracker](https://github.com/defai-digital/akidb/issues) · [Apache-2.0 license](LICENSE)
