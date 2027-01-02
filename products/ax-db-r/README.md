# AX DB-R

Use `ax-db` or `ax-db-r` with current builds. The original `akidb` command also works with earlier archives.

AX DB-R combines vectors, keywords, and bounded graph expansion in one Rust
retrieval service. Run the commands below from the monorepo root. AX Fabric
is optional for standalone use. For distributed serving, SeaweedFS supplies
immutable knowledge generations, PostgreSQL coordinates publication, and
full replicas serve from their own local indexes.

For an agent that must explain a decision, keep the citation, source version
and verification status with the application's record of the decision.
AX DB-R serves the evidence. The application owns task state and retries.
The [Memory developer preview](../../docs/development/authoritative-memory-preview.md)
is a separate opt-in ledger for one workspace per process. Its bounded BM25
recall operates independently of vector retrieval.

## Deployment direction

Containers are the primary deployment target. The [server and coordinator
images](../../docs/platform/INSTALL.md#ax-db-r-container-images) target
`linux/amd64`. Apple Silicon users can install the native
[macOS archive](../../docs/platform/INSTALL.md). A single-node container can
use a local persistent volume. Distributed serving uses separate AX DB-R,
SeaweedFS, PostgreSQL, and gateway services, with a local persistent volume
per retrieval replica. The native CLI is available for source development and
existing standalone installations. See the
[current deployment guide](../../deploy/README.md) and
[knowledge-serving runbook](../../docs/runbooks/knowledge-serving.md) for
available packaging and qualification.

## Start here

- **Try standalone:** [source-build quickstart](../../docs/development/quickstart.md)
  walks through diagnosis, safe indexing, and a verifiable pack using public
  synthetic documents. These commands ship in the v2.6.3 archive.
- **Integrate Fabric:** [lifecycle checklist](../../docs/development/fabric-integration.md)
  covers publication, activation, rollback, rebuild, and compatibility evidence.
- **Help improve reliability:** [contributor guide](../../CONTRIBUTING.md) explains
  minimal reproductions, regression tests, and safe diagnostic reports.

## What AX DB-R returns

A request can combine:

- durable vector storage and CPU HNSW (cosine, inner product, or L2; `f32` or
  `f16`)
- in-process BM25
- reciprocal rank fusion, optional reranking, and MMR
- typed metadata and tag filters, plus an optional SQLite metadata index
  (PostgreSQL is feature-gated)
- bounded graph expansion over a native GraphRAG index, without a second
  graph database

The agent call is `TextSearch` with `pack` set. That request returns
`ContextPackV1`: each passage has text, a score, a reason, and a citation,
plus the token budget, the counter name (`conservative_v1`), and whether the
budget or a filter candidate window cut the result. `conservative_v1` is an
estimate, not a guaranteed upper bound for a model's tokenizer; reserve prompt
and output headroom and validate against the target tokenizer. Vector `Search` stays a
top-k call and does not build that pack. `SearchResponse.candidate_limited`
reports an underfilled, bounded filtered scan for vector and text calls even
when `pack` is false; returned hits still satisfy the filter. The field is
presence-tracked so older peers cannot silently claim a complete scan.
Vector and text search apply the score threshold before loading response
metadata. Grouping can continue through the ranked candidates until the
page fills or the pool runs out.
Clients use gRPC, the Python and TypeScript SDKs, or the MCP `pack` tool. A
terminal UI and JSON operations commands are included for the operator.

Loopback is the default bind. Bearer tokens and workspace controls apply when
the server is reachable beyond the local machine.

## Two ways the data lives

**Writable standalone is the default.** Clients write vectors and records into
one AX DB process. This is the primary supported profile. Vectors and metadata
stay in local RocksDB. On startup, a matching HNSW snapshot is loaded. If the
snapshot is missing or does not match the stored vectors and index settings,
the HNSW graph is rebuilt from those vectors. A rebuild syncs changed internal
ID assignments in batches and preserves existing source timestamps. The
lexical index is rebuilt in memory from the persisted records.

On a snapshot reopen, AX DB-R can check native graph projections while loading
HNSW. It compares each active chunk's workspace and ID with its graph node
and projection manifest. References to unwritten chunks can add nodes, so a
larger graph alone does not trigger a rebuild. Startup replays pending writes
before applying repairs and discards a check if the database changed.
Setting `index.rebuild.reconcile_at_startup = false` skips the optional check.
Committed document, delete and refresh operations still replay.

**Published generations are optional and off by default.** AX Fabric publishes
an immutable, checksum-addressed knowledge generation. AX DB builds a local
projection in a shadow directory, verifies it, and then switches the serving
pointer. The projection can be discarded and rebuilt. AX Fabric object
storage and PostgreSQL retain the canonical data and publication state.
`--standalone` leaves this profile disabled.

## Where it runs

AX DB-R v2.6.3 uses the CPU-portable HNSW backend. Supported release targets are
macOS 27 or later on Apple Silicon and Ubuntu 24.04 or newer on AMD64.

| Operating system | Architecture | Delivery path |
| --- | --- | --- |
| macOS 27+ | Apple Silicon (`arm64`, M2 or newer) | Native release archive or source build |
| Ubuntu 24.04+ | AMD64 (`x86_64`) | Native release archive, source build, Docker or qualified Ansible artifact |

Linux ARM64 (including NVIDIA Thor), macOS Intel, Ubuntu older than 24.04,
other Linux distributions, and CUDA/GPU-accelerated index paths are outside
the support matrix. A successful source build on an unsupported target is not
a product support claim. See [Platform Support](../../docs/platform/SUPPORT.md).

Writable standalone is the default. The [Ubuntu AMD64 qualification](../../docs/quality/linux-amd64-knowledge-cell-qualification.md)
covers three full replicas and retrieval over 100,000 vectors of 768
dimensions. A separate failover drill used 1,000 vectors and 1,000 edges.
That run used MinIO. Current deployments use SeaweedFS.

## How one request becomes a pack

### One process

Callers reach a single `akidb server` process. That process authenticates the
request, plans retrieval, and returns either top-k hits or a cited pack.

![AX DB-R architecture. gRPC, MCP, and the CLI enter one server. Auth and a planner use CPU HNSW, BM25, optional SQL metadata, and a bounded graph, then RRF returns ContextPackV1. An expired search returns no partial pack. Optional rerank, MMR, and grouping run only when asked. Only active chunks fill a result slot. The default store is RocksDB plus an HNSW snapshot, and a repair can keep valid graph links. Generations, SeaweedFS, and PostgreSQL are off by default. Embeddings are external HTTP, not a database.](../../docs/images/system-block.svg)

Both lifecycles use this core. In the writable profile, vectors and metadata
stay in RocksDB. Startup loads a persisted HNSW snapshot when it matches the
stored vectors and index settings; otherwise it rebuilds the graph from those
vectors. The lexical index is rebuilt in memory from the persisted records. In
the generation profile, a manifest binds vector, lexical, payload, and graph
data to one immutable generation. AX DB builds that generation in a shadow
directory and changes the local serving pointer only after verification. Graph
expansion uses the same retrieval boundary.

Text-to-vector conversion stays behind an OpenAI-compatible embedding
interface and can be disabled when clients provide vectors directly.

### Query workflow

`TextSearch` is the agent call. With `pack` set, the same pipeline returns
`ContextPackV1`. Vector `Search` stays top-k and does not enter this path.

![TextSearch workflow. The server authenticates the caller, plans a mode, recalls with CPU HNSW and BM25, keeps eligible lexical hits before fusion, optionally expands the graph inside the RPC deadline, then returns top-k or ContextPackV1. Only active chunks fill a result slot. An expired search returns no partial pack. Another graph seed error sets degraded_mode. MMR stops once the requested evidence is collected.](../../docs/images/query-workflow.svg)

The planner selects vector, BM25, hybrid, graph, graph-hybrid, or SQL
retrieval from explicit request controls and query signals. Dense or hybrid
text search calls the embedding endpoint. `retrieval_mode=bm25` stays lexical.
SQL mode reads candidate IDs from the optional metadata index and can still
build a pack. Metadata and tag filters apply on this path, and packed context
stays tied to the returned source chunks.

When a dense search requests every indexed key and HNSW returns fewer,
AX DB-R retries with exact search if the current index still fits the
candidate budget. This protects replacement searches when identical vectors
leave only deleted neighbors reachable. Each affected query can incur one
extra scan. It applies the same deletion checks, filters and I8 reranking.
Concurrent writes can change the set of candidates during a search. When
the retry reaches the filter cap and the filter leaves fewer than `top_k`
hits, the response sets `candidate_limited`.

Smaller windows remain approximate. For example, 16,384 identical soft-deleted
keys plus one replacement exceed the default `max_postfilter_candidates` of
16,384. A filtered search can miss that replacement and report
`candidate_limited` until compaction removes the deleted keys. Verify recall
with a known query after large replacements.

Lexical recall applies workspace and metadata filters before eligible candidates
enter fusion. The fused list is filtered again. Optional reranking and diversity
operate on the retrieval candidate pool, whose size depends on `top_k`,
grouping, and graph expansion.

Graph expansion runs when the planner enables it. The defaults are depth 1
(maximum 3), 16 neighbors per seed, and 64 expanded nodes. At most 16 query
seeds and 16 hit seeds are used. Each hop multiplies the seed score by 0.85.
One candidate budget is shared across seeds. Neighbor ranking reads a node's
adjacency before keeping a page, so the cap follows edge weight rather than
edge-id order. If the RPC deadline expires during that walk, the call returns
deadline exceeded and does not serve a partial graph window. Any other seed
error is logged, `degraded_mode` is set, and the response keeps the remaining
seeds. `candidate_limited` is true when a capped scan, including a truncated
graph walk, leaves fewer hits than `top_k`.

MMR considers the full candidate pool and selects results on demand. A graph
pack can include additional eligible evidence beyond the response page.
Traversal can pass through unresolved references, but only active chunks
can fill result slots or provide context. A failed graph candidate lookup
sets `degraded_mode` and preserves the other results.

Parent context in a pack must also belong to the caller's workspace when
workspace ACLs are enabled.

The SQLite metadata adapter opens local files through AX DB-S's bundled
SQLite WAL mode. Set `sql.sqlite_path` to a local filesystem path. The
metadata mirror uses `synchronous=NORMAL` and is rebuilt from canonical
RocksDB records in batches at startup.

The adapter uses composite indexes for workspace and top-level `repo`
equality with recent-first ordering. For the default workspace, it merges
explicit default records with legacy records whose workspace is absent or
JSON null before limiting candidates. Existing databases build missing
indexes on the first open. The size of the metadata mirror determines the
one-time startup and disk cost.

Structured SQL retrieval also applies required typed text equalities on
simple top-level tag keys before the candidate limit. The full tag expression
is checked against the canonical metadata of each candidate.

### Write workflow

Writable standalone is the default. Clients write vectors and records into
the process. The document pipeline is a separate, optional way in.

![Write workflow. Direct vector writes and the optional document pipeline both map an external string ID to an internal integer, persist the vector and searchable metadata in one synced RocksDB batch, update in-memory indexes, and reload from a matching HNSW snapshot on startup. An uncertain index repair stops serving until restart.](../../docs/images/write-workflow.svg)

A delete leaves a tombstone until rebuild. Durability on this path is the
synced RocksDB write. The server write path does not use the WAL primitives
in the storage crate. A later pack can cite `source_uri`, `document_key`, or
`file` only when the writer stored one of those fields.

After an index or durable-write failure during a point upsert, the server
restores the previous ANN entry when it can verify the canonical state.
An uncertain or failed repair requires a restart before the shard resumes
serving requests.


New vector writes include searchable metadata in the ID mapping, in the same
synced batch as the vector payload. Existing records remain readable and use
the vector payload for metadata until the records are rewritten.

### Optional generation cell

This is the published-generation profile, not the default server. Canonical
data, publication, the local retrieval projection, and request routing stay
separate.

![Published generation workflow. AX Fabric publishes a checksum-addressed bundle to SeaweedFS and a control row to PostgreSQL. Each AX DB replica verifies the bundle, builds or resumes a journaled shadow projection, and serves it after the active pointer moves. An interrupted build leaves the active generation in place. Rollback moves that pointer.](../../docs/images/generation-workflow.svg)

SeaweedFS remains the canonical object store. PostgreSQL is the publication
and ordered checkpoint authority. Each AX DB node keeps an independent,
rebuildable full copy on local storage. A shadow build is journaled under a
hashed directory and can resume after an interruption. The active generation
keeps serving until validation evidence, a READY marker, and the serving-state
record agree. The pointer file is a recoverable cache of that record. Replicas
do not share live RocksDB or index files. NATS may later accelerate
notifications; it is not the correctness authority. The experimental Memory
preview is a separate single-process path, and it is off by default.

The checked-in implementation covers publication, independent
materialization and checkpoints, quorum activation, bounded GraphRAG
evidence, and read-only gateway failover. The qualified envelope is the
Ubuntu AMD64 100k × 768 cell above. See the
[knowledge-serving architecture](../../docs/architecture/knowledge-serving.md) for
ownership, consistency, and release boundaries.

### Deployment shapes

| Shape | Components | Status and intended use |
| --- | --- | --- |
| Mutable standalone | One `akidb` server and local storage | Default for a writable collection on one host |
| Immutable single node | SeaweedFS plus one generation-enabled AX DB server | Opt-in atomic-publication preview; no replication or failover |
| Full-replica cell | HA PostgreSQL, SeaweedFS, three independent AX DB-R replicas and two or more AX gateways | Qualified on Ubuntu AMD64 within the measured workload. PostgreSQL and object-store availability remain external responsibilities. |
| Multi-shard | Coordinator plus two or more independent shard servers | Fan-out search and capacity experiments; not the HA replica design |
| Ingestion stack | Upload gateway, parsers, NATS, SeaweedFS, ingestion workers, embedding service, and AX DB | Document-processing and integration workflows; its NATS stream is separate from knowledge-generation authority |

The coordinator merges results across shards and applies backpressure, but it
is not yet a replication layer. The current coordinator also does not forward
bearer/workspace metadata to shards. The Ansible cluster profile therefore
runs only on an isolated WireGuard service network and must not expose AX DB
ports publicly.

## Quick start

The commands below build and run the writable standalone server. That is the
default profile. Generation serving and MCP have separate entry points.

### Install a release

On macOS Apple Silicon or Linux AMD64, install a prebuilt release without a
Rust toolchain:

```bash
curl -fsSL https://raw.githubusercontent.com/defai-digital/ax-db/main/scripts/install.sh | sh
```

The script resolves the latest release, verifies the archive's SHA-256 before
extracting anything, and links `akidb` into `~/.akidb/bin`. Set
`AKIDB_VERSION` to pin a tag and `AKIDB_INSTALL_DIR` to change the prefix.
Use v2.1.0 or later for `start`, `doctor`, `index`, and `pack`.
See [`docs/platform/INSTALL.md`](../../docs/platform/INSTALL.md) for Homebrew
formula maintenance.

### Prerequisites

- Rust stable via [rustup](https://rustup.rs/)
- Protocol Buffers compiler (`protoc`)
- C/C++ build tools, CMake, Clang, and `pkg-config`

On macOS 27 or later:

```bash
xcode-select --install
brew install cmake protobuf
```

On Ubuntu 24.04 or newer on AMD64:

```bash
sudo apt-get update
sudo apt-get install -y \
  build-essential clang cmake libclang-dev libssl-dev \
  pkg-config protobuf-compiler
```

### Build

```bash
git clone https://github.com/defai-digital/ax-db.git
cd ax-db

cargo build --release -p ax-db-cli
```

Apple Silicon developers can run the full macOS validation path:

```bash
./scripts/build-on-mac-arm64.sh
```

### Run a standalone server

```bash
./target/release/akidb server \
  --standalone \
  --config config/standalone.toml
```

In another terminal:

```bash
./target/release/akidb health \
  --server 127.0.0.1:50051 \
  --require-ready
```

The default configuration binds to loopback and does not require a token for
loopback clients. To inspect available commands:

```bash
./target/release/akidb --help
./target/release/akidb server --help
```

### From a folder to a cited pack in three commands

With a local embedding server running (Ollama shown; LM Studio and llama.cpp
expose the same `/v1/embeddings` interface), start the server, index a folder,
and ask for a pack:

```bash
ollama pull nomic-embed-text

./target/release/akidb start &
./target/release/akidb index ./my-notes
./target/release/akidb pack "why does token refresh fail?" --token-budget 1024
```

`akidb start` renders the shipped Ollama profile into `~/.akidb/data` (override
with `--data-dir` or `AKIDB_HOME`) and runs a loopback-only standalone server
there, so there is no config file to write. It refuses to start if the gRPC
port is taken and warns if nothing answers at the embedding URL. Use
`--embedding-url`, `--embedding-model`, and `--dimensions` for another local
embedding server, and pass the same values to `akidb index`. To run from a
config file you manage, use `akidb server --standalone --config
config/standalone-ollama.toml` instead.

`akidb index` splits text files into line-aligned chunks and splits Rust,
Python, TypeScript/JavaScript, and Go files at top-level symbol boundaries, so
a signature stays with its body and doc comments. It embeds the chunks and
stores each with a `source_uri`, a document version, a content hash, and byte
offsets, so every passage in the pack names its file and span. Symbol
splitting is a dependency-free heuristic scanner, not a full parser; pass
`--symbol-chunking=false` for plain line-aligned chunks.

Re-running `akidb index` is incremental. It re-embeds only files whose content
changed, deletes the chunks of files you removed, and skips files that are
already stored, after checking the committed document head and every durable
chunk. Each bounded file is replaced atomically on a mutable standalone shard;
concurrent readers never see its in-progress revision. Requests are limited to
2,048 chunks / 3 MiB including vectors. The CLI rejects incompatible servers. It records what it stored in `~/.akidb/index-state/` (override with
`--state-dir` or `AKIDB_INDEX_STATE_DIR`), never inside your folder. Change
detection uses content hashes, so it works without git. `--full` re-embeds
everything. Keep the state directory to discover removed files for pruning;
a server document head, rather than local state, proves completeness.

It skips hidden entries, common credential filenames, dependency/build folders,
symlinks, binary files,
and files over 1 MiB, and it refuses a non-loopback embedding endpoint unless
you pass `--allow-remote-embeddings`. `akidb index --dry-run` lists what would
be indexed, exclusions, what is unchanged, and what would be removed. Add
literal paths with `.akidbignore` or repeatable `--exclude`. `akidb doctor --json`
produces a content-free prerequisite report. `akidb pack --verify-sources-under
<folder>` checks local citation bytes and hashes without fetching URLs.
`akidb pack --json`
prints the typed `ContextPackV1`. The index command and the server must use
the same embedding model and dimensions. PDFs and Office files go through the
document pipeline described above.

### Connect a client

- [TypeScript SDK](../../sdks/typescript/README.md)
- Rust: use the [Tonic bindings](../../crates/proto/Cargo.toml) from the source workspace. Canonical gRPC API: [`crates/proto/proto/akidb.proto`](../../crates/proto/proto/akidb.proto)

The JavaScript and TypeScript SDK covers vector CRUD, batch operations, collections, vector and text
search, cluster state, and health. Dense and hybrid text retrieval use an
embedding endpoint, while BM25-only and vector APIs can run without one.

### Run as an MCP server

```bash
./target/release/akidb mcp \
  --standalone \
  --config config/standalone.toml
```

MCP uses newline-delimited JSON-RPC on stdio and logs only to stderr.
The default tool list exposes `pack`, `search`, and `status`. Existing
integrations can still call the legacy `memory_write` and `memory_read` tools
by name. The [developer preview](../../docs/development/authoritative-memory-preview.md)
documents the separate, opt-in Memory profile.

## Text embeddings

AX DB calls an OpenAI-compatible `/v1/embeddings` endpoint when
`embedding.enabled = true`. On macOS, the included sidecar can serve local
Qwen native artifacts through `ax-engine`:

```bash
python3 scripts/ax_engine_embedding_server.py \
  --model-dir /path/to/Qwen3-Embedding-4B \
  --model-id Qwen/Qwen3-Embedding-4B \
  --port 8081

AX_ENGINE_MODEL_DIR=/path/to/Qwen3-Embedding-4B \
  ./scripts/validate-standalone.sh
```

Any compatible local embedding service works on macOS and Linux, including
Ollama, LM Studio, and llama.cpp's server. `config/standalone-ollama.toml` is
a ready profile for Ollama with `nomic-embed-text` (768 dimensions). Keep the
configured embedding dimension aligned with the collection/index dimension.

## Configuration and security

Start with [`config/standalone.toml`](../../config/standalone.toml) for a local
server or [`config/default.toml`](../../config/default.toml) for the complete option
reference.

| Section | Purpose |
| --- | --- |
| `server` | Bind address, gRPC port, and transport settings |
| `auth` / `auth.acl` | Loopback policy, legacy bearer token source, default workspace, and workspace enforcement |
| `auth.memory` / `auth.principals` | Disabled-by-default authoritative Memory workspace, versioned identities, credentials, scope ceilings, and capabilities |
| `memory` | Experimental authoritative ledger path, bounded recall limits, snapshots, and explicit retention declarations |
| `generation_serving` | Opt-in immutable generation paths, publication credential, S3 limits, and generation materialization |
| `generation_serving.replica_control` | Disabled-by-default PostgreSQL replica-worker settings for the Ubuntu AMD64 knowledge-serving profile |
| `index` | HNSW construction/search settings, metric, precision, filtering, and rebuild thresholds |
| `storage` | RocksDB and snapshot-related paths; WAL settings are reserved for the not-yet-wired server WAL path |
| `storage.seaweedfs` | S3-compatible object-store endpoint (SeaweedFS S3 gateway, port 8333 by default), bucket, credentials, and TLS for snapshots and generation bundles |
| `sql` | Optional SQLite or feature-gated PostgreSQL metadata index |
| `embedding` | Optional text embedding endpoint, model identity, dimensions, and timeouts |
| `observability` / `slo` | Logs, metrics, tracing, backpressure, and reference targets |

Security defaults and requirements:

- Keep `127.0.0.1` unless remote access is intentionally configured.
- A non-loopback server bind requires bearer authentication unless
  `auth.mode = "disabled"` is explicitly selected for an isolated network.
- Pass tokens through `AKIDB_AUTH_TOKEN` or a mode-`0600` file referenced by
  `AKIDB_AUTH_TOKEN_FILE`; never commit tokens or inventories.
- Authoritative Memory uses a separately registered principal credential and
  derives its workspace, namespace, purpose, sensitivity, entity, subject,
  session, task, agent, and capability ceilings from that server-side grant.
  Client fields can only narrow it.
- Single-node generation publication requires a distinct
  `AKIDB_GENERATION_CONTROL_TOKEN`; PostgreSQL replica mode removes that local
  control API and reads its database URL only from the configured environment
  variable, with verified TLS by default.
- The SeaweedFS S3 gateway serves every request anonymously when it is started
  without a credential configuration. Every documented deployment must start it
  with an S3 identity config (`-s3.config`); never point AX DB at an
  unauthenticated object-store gateway.
- Built-in server TLS is supported. The knowledge-cell profile also uses an
  encrypted private overlay, HTTPS at the gateway and SeaweedFS, and verified
  PostgreSQL TLS.
- Real Ansible inventories, vault-password files, SSH keys, and local agent
  instructions are gitignored and rejected by the CI sensitive-file policy.

See the [operations runbook](../../docs/runbooks/operations.md), [incident-response
runbook](../../docs/runbooks/incident-response.md), and [security review
baseline](../../docs/security/SECURITY_REVIEW.md) before exposing a deployment
beyond one trusted host.

## Validation

Run the portable workspace checks on every supported platform:

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets
cargo check --workspace --no-default-features
cargo test --workspace
python3 scripts/check-sensitive-files.py
```

SDK and proto-drift checks:

```bash
./sdks/check-proto-drift.sh
(cd sdks/typescript && npm ci && npm test)
```

Retrieval quality:

```bash
./scripts/qa_all.sh --build
python3 scripts/qa_vector_quality.py --build
```

When a local embedding model is available:

```bash
AX_ENGINE_MODEL_DIR=/path/to/model \
AX_ENGINE_MODEL=Qwen/Qwen3-Embedding-0.6B \
EMBEDDING_DIMENSIONS=1024 \
./scripts/qa_all.sh --build --require-text
```

## Performance evidence

The checked-in one-node reference artifact uses an Apple M3 Max with 128 GB of
memory and macOS 26.5.1. For 1,000,000 768-dimensional vectors and 5,000
`topK=10` queries, it recorded 586 queries/second with P95/P99 search latency
of 2.16/2.43 ms.

That result is a reproducible reference point, not a universal latency claim.
Dataset shape, dimensions, filters, HNSW settings, storage, concurrency, and
hardware all affect performance. See the [one-node benchmark
methodology](../../docs/quality/one-mac-benchmark.md) and [vector quality
gates](../../docs/quality/vector-quality.md).

## Retrieval source layout

```text
akidb/
├── crates/
│   ├── common/                 shared configuration, errors, metrics
│   ├── proto/                  canonical protobuf and gRPC bindings
│   ├── embedding/              embedding abstraction and client
│   ├── contracts/              API and invariant contracts
│   ├── invariants/             property-based safety checks
│   ├── faiss-wrapper/          portable usearch HNSW index
│   ├── graph/                  native persisted graph index
│   ├── retrieval/              BM25, planning, fusion, rerank, context
│   ├── sql/                    optional metadata SQL adapters
│   ├── storage/                RocksDB, ID mapping, WAL, snapshots
│   ├── grpc-server/            data and management services
│   ├── coordinator/            multi-shard routing and result merge
│   ├── server/                 shard/server composition
│   ├── cli/                    unified `akidb` command
│   ├── tui/                    terminal operations console
│   ├── benchmark/              load and latency tooling
│   └── ingestion-orchestrator/ document ingestion pipeline
├── sdks/                       Python and TypeScript clients
├── services/                   document parser and upload gateway
├── config/                     example runtime configuration
├── deploy/                     Docker and Ansible assets
├── docs/                       support, quality, security, and runbooks
└── scripts/                    build, validation, QA, and packaging tools
```

## Documentation

- [Documentation index](../../docs/README.md)
- [Knowledge-serving architecture](../../docs/architecture/knowledge-serving.md)
- [Immutable generation serving](../../docs/development/generation-serving-preview.md)
- [Authoritative Memory developer preview](../../docs/development/authoritative-memory-preview.md)
- [Platform support](../../docs/platform/SUPPORT.md)
- [Operations runbook](../../docs/runbooks/operations.md)
- [Knowledge-serving runbook](../../docs/runbooks/knowledge-serving.md)
- [Ansible deployment](../../deploy/ansible/README.md)
- [Ubuntu AMD64 knowledge-cell qualification](../../docs/quality/linux-amd64-knowledge-cell-qualification.md)
- [Linux AMD64 Authoritative Memory qualification](../../docs/quality/linux-amd64-authoritative-memory-qualification.md)
- [Market-readiness qualification](../../docs/quality/market-readiness-qualification.md)
- [Vector quality gates](../../docs/quality/vector-quality.md)
- [One-node benchmark](../../docs/quality/one-mac-benchmark.md)
- [Native GraphRAG plan and status](../../docs/development/native-graphrag-plan.md)

## Current limitations

- Immutable generation serving provides PostgreSQL-led full-replica
  convergence and generation-aware read failover. The Ubuntu AMD64 cell is
  qualified for a bounded retrieval envelope (100k vectors × 768 dimensions
  with smaller deterministic generation/failover drills). It does not make
  PostgreSQL or SeaweedFS highly available; production must supply those durable
  HA services.
- Privileged single-node publication remains an opt-in preview. The PostgreSQL
  replica worker rebuilds deterministic post-bundle revisions from ordered
  mutations; multi-replica convergence is implemented and qualified only for
  the documented Ubuntu AMD64 profile and envelope.
- Market-aligned ANN, competitor parity (Milvus/Weaviate on SIFT1M), larger
  graph tiers, and full serving-system soak/failure gates are automated but
  not a completed release verdict. See
  [market-readiness qualification](../../docs/quality/market-readiness-qualification.md).
- The multi-shard coordinator is not a replication layer and does not provide
  automatic placement, failover, or rebalancing.
- Coordinator authentication/workspace propagation to shards is not complete,
  which is one reason it is not the agent-facing HA gateway.
- The storage crate includes WAL primitives, but the server write path does not
  yet use the configured WAL.
- The native BM25 index is rebuilt in memory from persisted records.
- An expired search deadline fails the call. It does not return a partial
  pack. A graph seed failure that is not a deadline sets `degraded_mode`
  and keeps the rest of the result.
- An interrupted generation shadow build resumes from its journal. The
  active generation keeps serving until the new projection is verified.
- Linux packaging and knowledge-cell qualification cover AMD64. A cluster
  on Apple Silicon requires its own qualification.
- Linux ARM64, NVIDIA Thor, and CUDA/GPU-accelerated vector-index paths are
  unsupported release paths.
- Authoritative Memory is an experimental, single-process developer preview.
  Its immutable ledger, bitemporal/history APIs, retained replay, and
  reviewable deletion workflow are implemented for evaluation, but are not a
  production, system-of-record, multi-tenant, HA, or fleet qualification. A
  bounded synthetic Linux AMD64 systems envelope is published separately. See
  the [preview boundary](../../docs/development/authoritative-memory-preview.md) and
  [qualification report](../../docs/quality/linux-amd64-authoritative-memory-qualification.md).

## Contributing

See [CONTRIBUTING.md](../../CONTRIBUTING.md) for setup, tests, issue templates, and
the regression workflow. A useful contribution can be a small reproducible
failure or a retrieval example with an expected source, not only code.

## License

Apache License 2.0. See [LICENSE](../../LICENSE).

## Support

Use [GitHub Issues](https://github.com/defai-digital/ax-db/issues) for bug
reports, support questions, and feature requests.
