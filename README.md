# AkiDB

**Cited context for AI agents, DuckDB analytics for AX BI, and embedded SQL for Rust applications.**

[AkiDB v2.1.0](https://github.com/defai-digital/akidb/releases/tag/v2.1.0)
includes the AkiDB-R command line tools, the AkiDB-A rollup package,
and the AkiDB-S Rust preview. All three share an Apache-2.0 license.

[Choose a product](#choose-a-product) · [Try AkiDB-R](#try-akidb-r) · [Try AkiDB-S](#try-akidb-s) · [Releases](https://github.com/defai-digital/akidb/releases) · [Documentation](docs/README.md)

## Choose a product

| Product | What it does | Deployment and status |
| --- | --- | --- |
| [AkiDB-R](products/akidb-r/README.md) | Combines vector, keyword, and bounded graph retrieval for small-to-mid-sized RAG workloads. | Available. Container-first, from one node with local storage to SeaweedFS-backed full replicas. |
| [AkiDB-A](products/akidb-a/README.md) | Adds DuckDB analytics for AX BI. The first package computes detail counts, subtotals, and totals in one query. | Single node. The rollup package passed the AX BI owner compatibility test. Production routing is planned. |
| [AkiDB-S](products/akidb-s/README.md) | Embeds transactional SQL in one application process. Choose Turso MVCC for concurrent writers or SQLite WAL for direct file compatibility. | Rust 0.1.0 preview. [Apple Silicon](products/akidb-s/MACOS.md) in v2.1.0 and [Windows 11 x64](products/akidb-s/WINDOWS.md) in the newer source checkout. |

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
For the standalone source tarball, start in `akidb-s-0.1.0/` and follow
the [Rust guide](products/akidb-s/README.md#install-and-run). The separate
[Apple Silicon test kit](products/akidb-s/MACOS.md#ci-and-distribution-builds)
contains a prebuilt diagnostic utility and receipts. Its `RUN.md` gives
the commands for that ZIP.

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
