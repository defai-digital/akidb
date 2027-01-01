# AX DB

**Open data infrastructure for agentic AI** · Embedded SQL, cited retrieval and DuckDB analytics

An agent answering a support ticket needs to know which task it owns, which
source supports its answer and how many tickets it resolved. AX DB provides
three components you can use independently. Today your application connects
them and controls what data each one can see.

[Choose a component](#choose-a-product) · [Diagrams](#diagrams) · [Try AX DB-S](#try-ax-db-s) · [Try AX DB-R](#try-ax-db-r) · [Try AX DB-A](#try-ax-db-a) · [Documentation](docs/README.md) · [Releases](https://github.com/defai-digital/ax-db/releases)

## Moving from AkiDB

AX DB is the new name for AkiDB. The license remains [Apache 2.0](LICENSE).
To update an existing checkout, run
`git remote set-url origin https://github.com/defai-digital/ax-db`.

| Component | Command from current source | Existing command |
| --- | --- | --- |
| AX DB-R · Retrieval | `ax-db` or `ax-db-r` | `akidb` |
| AX DB-S · SQL transactions | `ax-db-s` | `akidb-s` |
| AX DB-A · Analytics | `ax-db-a` | `akidb-a` |

[Build or install the commands](docs/platform/INSTALL.md#ax-db-commands).

**Using Docker?** Update your [AX DB-R image references](docs/platform/INSTALL.md#ax-db-r-container-images)
to `ghcr.io/defai-digital/ax-db-server` and `ghcr.io/defai-digital/ax-db-coordinator`.
The current source packages are `ax-db-a`, `ax-db-s`, `@ax-db/client` for
TypeScript. Rust path dependencies and Node.js imports use these names. Existing
`AKIDB_*` settings, data directories and gRPC service names remain compatible.
Earlier GitHub releases retain their original filenames and commands.
Client development targets JavaScript, TypeScript and Rust. The Python SDK
is retired.

## Choose a product

| Start with | What you can do today | How it runs |
| --- | --- | --- |
| [AX DB-S · Transactions](products/ax-db-s/README.md) | Store task state and audit rows together in your own SQL schema. Start with SQLite WAL, or explicitly select Turso MVCC for measured independent-row concurrency. The 1.2.1 source can also serve registered reads of a pinned snapshot. | Embedded Rust library. One process owns the live file and opens a session per worker. |
| [AX DB-R · Knowledge](products/ax-db-r/README.md) | Retrieve cited passages with vectors, BM25 and bounded graph expansion. [Versioned Memory](docs/development/authoritative-memory-preview.md) is a separate opt-in developer preview. | Rust service. [Linux AMD64 containers](docs/platform/SUPPORT.md#delivery-and-deployment-matrix) or native archives for Apple Silicon and Ubuntu AMD64. |
| [AX DB-A · Analytics](products/ax-db-a/README.md) | Define metrics, aggregate authorized facts, compare periods and verify the evidence behind run reports. On `main`, AX DB-A 1.1.0 diagnoses a change, scores a seasonal series, and serves named metrics on loopback. | Node.js and TypeScript over DuckDB. The package includes an SDK, a local CLI, and loopback gRPC. |

**[AkiDB v2.6.3](https://github.com/defai-digital/ax-db/releases/tag/v2.6.3)**
ships the AX DB-R tools, AX DB-S 1.2.1 Rust source and the standalone
**AX DB-A 1.1.0-rc.4** SDK, CLI and [chart starter](#try-ax-db-a).

**AX DB-A 1.1.0** on `main` passed four-hour native tests on Apple Silicon,
Ubuntu AMD64 and Windows x64. The v2.6.3 downloads above still contain
the earlier release candidate.
See the [platform matrix](docs/platform/SUPPORT.md),
[analytics qualification](docs/quality/ax-db-a-1.1-rc.md) and [SQL release checks](products/ax-db-s/GA.md).

### Changes since v2.5.0

| Component | Since v2.5.0 |
| --- | --- |
| AX DB-A | Bounded diagnosis sessions, ratio-of-sums contributions when the host allows them, and seasonal anomaly discovery on an authorized UTC day or month series. `series.trend` is a bounded Theil–Sen slope. A population gate holds a missing or undersized calendar bucket out of the business findings. A published summary carries a claim graph for the permitted plan and its ordered evidence. Replay reads that snapshot again when the host retains it. `adviseRollups` chooses exact rollups under measured limits, and `analyzeRunsWithEvidence` checks cited runs in the same call. `ax-db-a serve` exposes the same named metrics on loopback gRPC. See the [analysis session](products/ax-db-a/README.md#run-an-analysis-session) and the [analytics interface](docs/development/product-interfaces.md#ax-db-a). |
| AX DB-R | An expired search deadline fails the call and does not return a partial pack. Graph walks rank neighbors by weight and can resume an interrupted generation shadow from its journal. A non-deadline seed error returns the rest of the result with `degraded_mode`. Unresolved graph hits do not fill a result slot. MMR and grouping walk the live candidate pool only when the request asks. Startup can repair scoped graph links, check stale references against canonical records, and leave valid references in place. The v1 HNSW fingerprint is unchanged. Diagrams are in the [AX DB-R guide](products/ax-db-r/README.md#how-one-request-becomes-a-pack). |
| AX DB-S | Inside one transaction, a later write can reuse a foreign-key check for tables that triggers and foreign-key actions cannot change. Conflicting batch retries queue on that file. A held writer can still outlast the retry budget. When only a minority of batches conflict, a bounded number of first attempts can proceed; immediate writers, foreign-key reservations, and final retries keep exclusive slots. The Node.js preview closes sessions and waits for admitted work before it releases the native handle. `ax-db-s` can verify a backup or serve registered reads of a pinned snapshot over the CLI, MCP, and loopback gRPC. Those reads reuse one read-only connection, do not open the live file, and a later call can see Busy while a cancelled reader stops. See the [snapshot interface](docs/development/product-interfaces.md#ax-db-s). |

## Diagrams

### Three databases

![Three databases. The application calls AX DB-S, AX DB-R, and AX DB-A. AX DB-S chooses one engine, SQLite WAL or Turso MVCC, and keeps the live file in that process. AX DB-R stores in local RocksDB. AX DB-A sends read-only SQL to DuckDB. No arrow joins the three columns. v2.6.3 can serve a pinned S snapshot or named A metrics on loopback. Each listener opens only its own file.](docs/images/three-systems.svg)

### AX DB-S architecture

![AX DB-S architecture. The Rust application, or a preview Node.js binding, embeds the AX DB-S library. That library opens one engine for the file: SQLite WAL through ax_db_s::open, or Turso MVCC through Database::open. Live writes stay in that process. The library does not call AX DB-R or AX DB-A. Registered snapshot reads use a pinned copy.](docs/images/ax-db-s-architecture.svg)

### AX DB-R architecture

![AX DB-R architecture. gRPC, MCP, and the CLI enter one server. Auth and a planner use CPU HNSW, BM25, optional SQL metadata, and a bounded graph, then RRF returns ContextPackV1. An expired search returns no partial pack. Optional rerank, MMR, and grouping run only when asked. Only active chunks fill a result slot. The default store is RocksDB plus an HNSW snapshot, and a repair can keep valid graph links. Generations, SeaweedFS, and PostgreSQL are off by default. Embeddings are external HTTP, not a database.](docs/images/system-block.svg)

### AX DB-A architecture

![AX DB-A architecture. The host, the CLI, local MCP, or loopback gRPC asks the AX DB-A SDK for a named metric. The SDK sends read-only SQL to DuckDB, which is the engine. Agents do not write SQL. DuckDB does not open AX DB-S or AX DB-R. Diagnosis, seasonality, claims, and replay are in 1.1.0-rc.4.](docs/images/ax-db-a-architecture.svg)

Request paths for search, writes, and published generations stay in the [AX DB-R guide](products/ax-db-r/README.md#how-one-request-becomes-a-pack). The analysis session stays in the [AX DB-A guide](products/ax-db-a/README.md#run-an-analysis-session). Loopback listeners are in the [command and service interfaces](docs/development/product-interfaces.md).

### Where the components fit together

Our goal is a **unified data platform for agentic AI**. The first planned
workflow follows a task through interruption and recovery, keeps a reference
to the evidence used and counts the outcome once across retries. A shared
SDK, automatic delivery between components and coordinated restore are
planned work. Each component has its own commit and recovery boundary.
Three building blocks are in preview:

- `ax_db_s::tasks` commits fenced task transitions with audit events and
  pending deliveries, on SQLite WAL or managed MVCC, and dispatches them
  with a local recovery fence.
- `stageAkidbSSnapshot` loads an offline AX DB-S backup into the DuckDB
  connection the host provides.
- AX DB-A exports signed replay receipts that the host can store and
  import later.

See the [priorities after v2.6.3](docs/product/agentic-data-platform.md#priorities-after-v263).

Read the [product requirements](docs/product/agentic-data-platform.md) and
[architecture decision](docs/adr/0001-agentic-data-platform.md) for the
proposed workflow and the tests it must pass. The [AX DB-A roadmap](docs/product/ax-db-a-prd.md)
describes the **Agentic Analytics Engine** over DuckDB and its release criteria.

**Try the three components together.** The [local reporting example](docs/development/ax-db-a-runs.md#5-check-a-report-across-the-three-components)
records two verified AX DB-R references for one run in AX DB-S. AX DB-A
uses committed snapshots to count the run once. The example also checks
what happens when the document changes or the reader loses access.

## Try AX DB-R

Use the [installer](docs/platform/INSTALL.md) or build from source. Index
the public fixture using the [quickstart](docs/development/quickstart.md).
Run this query from the root of the repository or the extracted
macOS or Linux platform archive. For an older archive, use `akidb` in place of `ax-db`.

```bash
ax-db pack "Cedar service health endpoint" --retrieval-mode bm25 \
  --verify-sources-under contracts/fixtures/adoption/documents --json
```

The fixture returns a passage from
[`runbook.md`](contracts/fixtures/adoption/documents/runbook.md) with the
health endpoint's port **7410**, a source URI, byte offsets, and a verified
source status. The server exposes the same context pack through gRPC and
the MCP `pack` tool.

## Try AX DB-S

**Embed SQL in a Rust app.** Use `products/ax-db-s/` as a Cargo path
dependency to evaluate 1.2.1. Start with the SQLite-only dependency in the
[Rust guide](products/ax-db-s/README.md#direct-sqlite-access). Enable the
[MVCC option](products/ax-db-s/README.md#concurrent-writes-with-turso) explicitly when the workload requires it. The [1.x support scope](products/ax-db-s/GA.md)
covers one application process with multiple connections on local storage.

**Move an existing database.** [Rehearse the upgrade](products/ax-db-s/README.md#upgrading-from-030)
on copies. Use `open_existing` for routine startup and `restore` to verify
and restore a backup to a new path. Managed schema changes exclude active
operations. For decisions that depend on several rows, use an immediate
SQLite transaction or configure the shared MVCC handle with
`WritePolicy::Immediate`. Foreign keys serialize managed MVCC writers.
Applications using 0.2.1 should also review the [managed session changes](products/ax-db-s/README.md#upgrading-from-021).

**Download the SQL package.** AX DB v2.6.3 provides the
[1.2.1 Rust source](https://github.com/defai-digital/ax-db/releases/download/v2.6.3/akidb-s-1.2.1-source.tar.gz)
and [diagnostics ZIPs](products/ax-db-s/README.md#platform-coverage) for
Windows x64, macOS arm64 and Ubuntu AMD64. Verify the matching checksum.
For the v2.6.3 source archive, use the [rebuild helper](scripts/legacy/README.md).
Current source includes the managed MVCC implementation in this repository.
In a diagnostics ZIP, follow `RUN.md` to test a disposable database.

**Run the engine probes.**
With Rust, a C compiler, libclang, and the `sqlite3` command available, run
the probes from the repository root or a platform archive containing
`products/`. Each uses a temporary database and prints JSON. No server
or account is required.

```sh
manifest=products/ax-db-s/Cargo.toml
cargo run --locked --manifest-path "$manifest" --example qualification -- sqlite probe
cargo run --locked --manifest-path "$manifest" --example qualification -- turso probe
```

Stock `sqlite3` can read the SQLite database directly. To read Turso data
with that tool, call `export_sqlite` and open the resulting snapshot.
Keep each database on private local storage. Review the
[transaction and file guidance](products/ax-db-s/README.md#transactions-and-isolation)
before storing application data.

**Read a pinned snapshot.** The embedded library still owns the live file.
Build `ax-db-s` with the `interfaces` feature to verify a backup, or to run
a named read over the CLI, MCP, or loopback gRPC. The listener reuses one
read-only connection on a pinned SQLite copy. A later call can see Busy
while a cancelled reader stops. See the
[snapshot interface](docs/development/product-interfaces.md#ax-db-s).

## Try AX DB-A

**Try a chart without a checkout.** Download the [starter ZIP](https://github.com/defai-digital/ax-db/releases/download/v2.6.3/akidb-a-1.1.0-rc.4-starter.zip)
and [verify its SHA-256](docs/development/ax-db-a-charts.md#download-a-tested-starter).
Extract it in a new directory on macOS Apple Silicon, Windows x64 or Linux
AMD64. With Node.js 26 or later, run these commands inside that directory.

```sh
npm ci --ignore-scripts --include=optional
npm test
```

Expect **USD 90.10 from three paid orders**. The same ZIP includes the
[installable SDK and CLI](products/ax-db-a/README.md#installation).
This candidate checks run history during full rebuilds, retires cached
results when a version changes, and preserves small differences between
large measurements. See the [upgrade notes from 1.0.0-rc.4](products/ax-db-a/README.md#upgrading-from-100-rc4).

**From source**, run the [local example](products/ax-db-a/examples/agent-runs.mjs) over a
temporary database. The two models succeed in 1 of 1 and 1 of 9 runs.
The combined success rate is 20%. The [host guide](docs/development/ax-db-a-runs.md)
explains the snapshot, permissions and exact decimal results.

```sh
npm --prefix products/ax-db-a ci --ignore-scripts
npm --prefix products/ax-db-a run example
node products/ax-db-a/examples/chart-demo.mjs
```

The source examples diagnose a sales change and score a seasonal series.

```sh
npm --prefix products/ax-db-a run example:diagnosis
npm --prefix products/ax-db-a run example:anomaly
```

The [analysis session](products/ax-db-a/README.md#run-an-analysis-session)
shows which work the host must authorize. The [three-database diagram](#three-databases)
shows that this call does not open the other two engines.

**Serve named metrics.** `ax-db-a serve` listens on loopback with a
bearer token and the same policy as MCP. See the
[analytics interface](docs/development/product-interfaces.md#ax-db-a).

Use the [local CLI tutorial](docs/development/ax-db-a-catalog.md) to
analyze an orders snapshot with a workspace and row policy. Or
[install the standalone SDK](products/ax-db-a/README.md#installation)
to register your own facts, dimensions, relationships and measures.
The [statistics guide](docs/development/ax-db-a-statistics.md) covers
period comparisons, anomalies, additive contributions and inference.

**Try the released count compiler.** From the repository root, generate a query that counts runs
by outcome and returns a grand total. The application supplies an authorized
view with one row per run and binds the workspace when it executes the SQL.

```sh
node --input-type=module <<'JS'
import { compileCountRollup } from './products/ax-db-a/index.mjs'
console.log(compileCountRollup({
  sourceSql: 'SELECT outcome FROM run_summary WHERE workspace_id = ?',
  dimensions: ['outcome'],
  groupingSets: [['outcome'], []]
}))
JS
```

See the [package guide](products/ax-db-a/README.md) and
[direct DuckDB measurements](docs/quality/ax-db-a-counts.md).

## Deploy AX DB-R

- **One node.** Start with local persistent storage for the writable server.
  See the [platform and installation guide](docs/platform/SUPPORT.md).
- **Distributed serving.** Serve immutable knowledge generations from
  independent local replicas. SeaweedFS holds the generation artifacts,
  and PostgreSQL coordinates publication and replica progress. See the
  [knowledge-serving architecture](docs/architecture/knowledge-serving.md)
  and [AX Fabric integration guide](docs/development/fabric-integration.md).

## Validation

- **AX DB-R** has [retrieval tests and benchmarks](products/ax-db-r/README.md#validation).
- **AX DB-A** has [independent reference tests](products/ax-db-a/README.md#testing)
  and [release evidence](docs/quality/ax-db-a-rc.md).
- **AX DB-S** uses a [separate Cargo workspace](products/ax-db-s/README.md#qualification).
  See the [platform coverage](products/ax-db-s/README.md#platform-coverage)
  for Windows, macOS and Linux.

<details>
<summary>Repository layout</summary>

```text
products/
  ax-db-r/   Retrieval guide and release entry points
  ax-db-a/   DuckDB analytics package and its tests
  ax-db-s/   Embedded SQL library and engine qualification
crates/      Rust workspace for the retrieval runtime and tooling
sdks/        JavaScript and TypeScript retrieval client
services/    Document ingestion services
docs/        Architecture, support, qualification, and operations
scripts/     Validation, packaging, and benchmarks
```

Build retrieval from the root Rust workspace, run it with `ax-db`, or connect
with `@ax-db/client`. Rust clients can use the canonical gRPC contract.

</details>

[Contributing](CONTRIBUTING.md) · [Issue tracker](https://github.com/defai-digital/ax-db/issues) · [Apache-2.0 license](LICENSE)
