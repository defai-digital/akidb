# AkiDB

**Data tools for agentic AI** · Embedded SQL, cited retrieval and DuckDB analytics

An agent answering a support ticket needs to know which task it owns, which
source supports its answer and how many tickets it resolved. AkiDB provides
three components you can use independently. Today your application connects
them and controls what data each one can see.

[Choose a component](#choose-a-product) · [Diagrams](#diagrams) · [Try AkiDB-S](#try-akidb-s) · [Try AkiDB-R](#try-akidb-r) · [Try AkiDB-A](#try-akidb-a) · [Documentation](docs/README.md) · [Releases](https://github.com/defai-digital/akidb/releases)

## Choose a product

| Start with | What you can do today | How it runs |
| --- | --- | --- |
| [AkiDB-S · Transactions](products/akidb-s/README.md) | Store task state and audit rows together in your own SQL schema. Choose SQLite WAL or Turso MVCC. | Embedded Rust library. One process owns the local database and opens a session per worker. |
| [AkiDB-R · Knowledge](products/akidb-r/README.md) | Retrieve cited passages with vectors, BM25 and bounded graph expansion. [Versioned Memory](docs/development/authoritative-memory-preview.md) is a separate opt-in developer preview. | Rust service. [Linux AMD64 containers](docs/platform/SUPPORT.md#delivery-and-deployment-matrix) or native archives for Apple Silicon and Ubuntu AMD64. |
| [AkiDB-A · Analytics](products/akidb-a/README.md) | Define metrics, aggregate authorized facts, compare periods and verify the evidence behind run reports. This checkout can also diagnose a change and score a seasonal series. | Node.js and TypeScript over DuckDB. The candidate includes an SDK and local CLI. AX BI keeps its existing production route. |

**[AkiDB v2.5.0](https://github.com/defai-digital/akidb/releases/tag/v2.5.0)**
ships the AkiDB-R tools, AkiDB-S 1.0.1 Rust source and the standalone
**AkiDB-A 1.1.0-rc.1** SDK, CLI and [chart starter](#try-akidb-a).
The analytics SDK remains a release candidate pending 24-hour tests on
each supported platform.
See the [platform matrix](docs/platform/SUPPORT.md),
[analytics qualification](docs/quality/akidb-a-1.1-rc.md) and [SQL release checks](products/akidb-s/GA.md).

### In this checkout

[v2.5.0](https://github.com/defai-digital/akidb/releases/tag/v2.5.0) is the
latest tagged release. The downloadable archives and the AkiDB-A 1.1.0-rc.1
starter do not include the behavior below. Build from this tree to use it.

| Component | Since v2.5.0 |
| --- | --- |
| AkiDB-A | Bounded diagnosis sessions, ratio-of-sums contributions when the host allows them, and seasonal anomaly discovery on an authorized UTC day or month series. See the [analysis session](#akidb-a-analysis-session). |
| AkiDB-R | Graph walks obey the RPC deadline, rank neighbors by weight, and can resume an interrupted generation shadow from its journal. A non-deadline seed error returns the rest of the result with `degraded_mode`. See the [query](#text-search) and [generation](#published-generations) diagrams. |
| AkiDB-S | Inside one transaction, a later write can reuse a foreign-key check for tables that triggers and foreign-key actions cannot change. The Node.js preview closes sessions and waits for admitted work before it releases the native handle. |

## Diagrams

### AkiDB-R server

![AkiDB block diagram. gRPC SDKs, MCP, and operator tools enter one server. The server plans retrieval across an embedding client, CPU HNSW, BM25, and optional SQL, fuses with RRF, expands a bounded graph inside the RPC deadline, and returns ContextPackV1. RocksDB and an HNSW snapshot hold local state.](docs/images/system-block.svg)

### Text search

![TextSearch workflow. The server authenticates the caller, plans a mode, recalls with CPU HNSW and BM25, keeps eligible lexical hits before fusion, optionally expands the graph inside the RPC deadline, then returns top-k or ContextPackV1. Deadline expiry fails the call. Another graph seed error sets degraded_mode.](docs/images/query-workflow.svg)

### Writes

![Write workflow. Direct vector writes and the optional document pipeline both map an external string ID to an internal integer, persist the vector and searchable metadata in one synced RocksDB batch, update in-memory indexes, and reload from a matching HNSW snapshot on startup. An uncertain index repair stops serving until restart.](docs/images/write-workflow.svg)

### Published generations

![Published generation workflow. AX Fabric publishes a checksum-addressed bundle to SeaweedFS and a control row to PostgreSQL. Each AkiDB replica verifies the bundle, builds or resumes a journaled shadow projection, and serves it after the active pointer moves. An interrupted build leaves the active generation in place. Rollback moves that pointer.](docs/images/generation-workflow.svg)

### AkiDB-A analysis session

![Analysis session. The host authorizes one snapshot. diagnose_change reconciles an additive change, or a ratio of sums when the host allows it. discover_anomaly scores a UTC day or month series with seasonal MAD. The result cites the authorized queries.](docs/images/analysis-workflow.svg)

### Where the components fit together

Our goal is a **unified data platform for agentic AI**. The first planned
workflow follows a task through interruption and recovery, keeps a reference
to the evidence used and counts the outcome once across retries. A shared
SDK, automatic delivery between components and coordinated restore are
planned work. Each component has its own commit and recovery boundary.

Read the [product requirements](docs/product/agentic-data-platform.md) and
[architecture decision](docs/adr/0001-agentic-data-platform.md) for the
proposed workflow and the tests it must pass. The [AkiDB-A roadmap](docs/product/akidb-a-prd.md)
describes the **Agentic Analytics Engine** over DuckDB and its release criteria.

**Try the three components together.** The [local reporting example](docs/development/akidb-a-runs.md#5-check-a-report-across-the-three-components)
records two verified AkiDB-R references for one run in AkiDB-S. AkiDB-A
uses committed snapshots to count the run once. The example also checks
what happens when the document changes or the reader loses access.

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

**Embed SQL in a Rust app.** Use `products/akidb-s/` as a Cargo path
dependency to evaluate 1.0.1. The [Rust guide](products/akidb-s/README.md#install-and-run)
has examples for both engines. The [1.0 support scope](products/akidb-s/GA.md)
covers one application process with multiple connections on local storage.

**Evaluate a move to 1.0.** [Rehearse the upgrade](products/akidb-s/README.md#upgrading-from-030)
on copies. Use `open_existing` for routine startup and `restore` to verify
and restore a backup to a new path. Managed schema changes exclude active
operations. For decisions that depend on several rows, configure the shared
handle with `WritePolicy::Immediate`. Foreign keys serialize managed writers.
Applications using 0.2.1 should also review the [managed session changes](products/akidb-s/README.md#upgrading-from-021).

**Download the SQL package.** AkiDB v2.5.0 provides the
[1.0.1 Rust source](https://github.com/defai-digital/akidb/releases/download/v2.5.0/akidb-s-1.0.1-source.tar.gz)
and [diagnostics ZIPs](products/akidb-s/README.md#platform-coverage) for
Windows x64, macOS arm64 and Ubuntu AMD64. Verify the matching checksum.
In a diagnostics ZIP, follow `RUN.md` to test a disposable database.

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

## Try AkiDB-A

**Try a chart without a checkout.** Download the [starter ZIP](https://github.com/defai-digital/akidb/releases/download/v2.5.0/akidb-a-1.1.0-rc.1-starter.zip)
and [verify its SHA-256](docs/development/akidb-a-charts.md#download-a-tested-starter).
Extract it in a new directory on macOS Apple Silicon, Windows x64 or Linux
AMD64. With Node.js 24 or later, run these commands inside that directory.

```sh
npm ci --ignore-scripts --include=optional
npm test
```

Expect **USD 90.10 from three paid orders**. The same ZIP includes the
[installable SDK and CLI](products/akidb-a/README.md#installation).
This candidate checks run history during full rebuilds, retires cached
results when a version changes, and preserves small differences between
large measurements. See the [upgrade notes from 1.0.0-rc.4](products/akidb-a/README.md#upgrading-from-100-rc4).

**From source**, run the [local example](products/akidb-a/examples/agent-runs.mjs) over a
temporary database. The two models succeed in 1 of 1 and 1 of 9 runs.
The combined success rate is 20%. The [host guide](docs/development/akidb-a-runs.md)
explains the snapshot, permissions and exact decimal results.

```sh
npm --prefix products/akidb-a ci --ignore-scripts
npm --prefix products/akidb-a run example
node products/akidb-a/examples/chart-demo.mjs
```

This checkout can also diagnose a sales change and score a seasonal series.
Those two examples are not in the 1.1.0-rc.1 starter.

```sh
npm --prefix products/akidb-a run example:diagnosis
npm --prefix products/akidb-a run example:anomaly
```

The [analysis session](#akidb-a-analysis-session) shows which work
the host must authorize.

Use the [local CLI tutorial](docs/development/akidb-a-catalog.md) to
analyze an orders snapshot with a workspace and row policy. Or
[install the standalone SDK](products/akidb-a/README.md#installation)
to register your own facts, dimensions, relationships and measures.
The [statistics guide](docs/development/akidb-a-statistics.md) covers
period comparisons, anomalies, additive contributions and inference.

**Try the released count compiler.** From the repository root, generate a query that counts runs
by outcome and returns a grand total. The application supplies an authorized
view with one row per run and binds the workspace when it executes the SQL.

```sh
node --input-type=module <<'JS'
import { compileCountRollup } from './products/akidb-a/index.mjs'
console.log(compileCountRollup({
  sourceSql: 'SELECT outcome FROM run_summary WHERE workspace_id = ?',
  dimensions: ['outcome'],
  groupingSets: [['outcome'], []]
}))
JS
```

See the [package guide](products/akidb-a/README.md) and
[direct DuckDB and AX BI measurements](docs/quality/akidb-a-counts.md).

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
- **AkiDB-A** has [independent reference tests](products/akidb-a/README.md#testing),
  [AX BI owner checks](products/akidb-a/README.md#ax-bi-compatibility) and
  [release evidence](docs/quality/akidb-a-rc.md).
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
