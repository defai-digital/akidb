# Platform Support

AX DB-A, AX DB-R and AX DB-S share version 3.0.0. Each component has
its own supported platforms and test coverage.

## Choose a package

| Product | What ships in v3.0.0 | Platform scope |
| --- | --- | --- |
| [AX DB-R 3.0.0](../../products/ax-db-r/README.md) | Server, coordinator and CLI | Native archives for Apple Silicon and Ubuntu AMD64. Published Docker images target `linux/amd64` only. |
| [AX DB-A 3.0.0](../../products/ax-db-a/README.md) | Node.js SDK and CLI tarball, chart starter ZIP, verification receipt and development SBOM | Node.js 26 or later. Use a host executor or the pinned DuckDB peer. Supported targets are macOS 27+ on Apple Silicon, Ubuntu 24.04 AMD64 and Windows x64. |
| [AX DB-S 3.0.0](../../products/ax-db-s/README.md#platform-coverage) | Rust source and three native diagnostic utilities | [Windows x64](../../products/ax-db-s/WINDOWS.md), [macOS 27+ on Apple Silicon](../../products/ax-db-s/MACOS.md) and Ubuntu 24.04 AMD64. Use one application process and local storage. |

See the [installation guide](INSTALL.md) for downloads and checksum verification.

The AX DB-A package includes loopback `ax-db-a serve`. Build the optional
AX DB-S `interfaces` feature from the source archive for `ax-db-s serve`.
See [command and service interfaces](../development/product-interfaces.md).

All three components require **macOS 27 or later** on Apple
Silicon. AX DB-R also requires an M2 or newer chip. See the
[AX DB-A qualification record](../quality/ax-db-a-1.1-rc.md) for the
stable SDK and historical results.

For AX DB-S 3.0.0, see the [support contract and platform results](../../products/ax-db-s/GA.md#platform-evidence).
The supported deployment uses one process with separate sessions. A
second MVCC process must wait until the original owner closes or exits.
Use local storage and keep the main database and journals together.

## Four-hour native qualification

The table records the versions tested before the 3.0.0 version alignment.
The [release check](../../scripts/verify_release.py) verifies the original
reports at the reviewed revision and checks the version-only changes in
the measured inputs. The 3.0.0 packages have separate build, installation
and recovery checks. No additional four-hour runs were performed.

Each report below covers one continuous run of
[revision f38bd10](https://github.com/defai-digital/ax-db/commit/f38bd1020ed36c31220131e0fc1baa80c851b076).
The Mac runs used separate machines. GitHub Actions ran the
[Ubuntu](https://github.com/defai-digital/ax-db/actions/runs/53211083995)
and [Windows](https://github.com/defai-digital/ax-db/actions/runs/53211086732)
jobs. The links in the table open the original reports.

| Product | Apple Silicon | Ubuntu 24.04 AMD64 | Windows Server 2025 x64 |
| --- | --- | --- | --- |
| AX DB-A 1.1.0 | [M4 Pro, macOS 27.3.1](../quality/evidence/akidb-a/1.1.0/darwin-arm64.json) | [Analytics](../quality/evidence/akidb-a/1.1.0/linux-x64.json) | [Analytics](../quality/evidence/akidb-a/1.1.0/win32-x64.json) |
| AX DB-S 1.2.1 | [M2 Ultra, macOS 27.3.1](../quality/evidence/akidb-s/1.2.1/macos-arm64.json) | [SQL](../quality/evidence/akidb-s/1.2.1/linux-amd64.json) | [SQL](../quality/evidence/akidb-s/1.2.1/windows-x64.json) |
| AX DB-R 3.0.0 | [M5 Max, macOS 27.3](../quality/evidence/akidb-r/3.0.0/macos-arm64.json) | [Retrieval](../quality/evidence/akidb-r/3.0.0/linux-amd64.json) | Outside the release matrix |

See the [release checks](../runbooks/release-soak.md) for workload limits
and how to verify all eight reports. The retrieval runs cover a single
standalone server and include reopening the store after a restart.

## AX DB-R deployment choices

Use a single writable server and a local volume for an application that
manages its own documents. Choose full replicas for read failover over
published generations. The [Memory developer preview](../development/authoritative-memory-preview.md)
uses a separate single-process ledger. Its results do not establish
replicated Memory support.

## Runtime matrix

| Operating system | Architecture | Rust target | Scope |
| --- | --- | --- | --- |
| macOS 27+ | Apple Silicon ARM64, M2 or newer | `aarch64-apple-darwin` | Native standalone on Mac Studio, Mac mini and MacBook |
| Ubuntu 24.04+ | AMD64 | `x86_64-unknown-linux-gnu` | Native standalone, published containers and the measured full-replica profile |

Both native targets use portable HNSW (`usearch`). The release matrix excludes
Intel Macs, Linux ARM64, Ubuntu before 24.04, other Linux distributions and
GPU-accelerated vector indexes.

## Delivery and deployment matrix

| Path | macOS 27+ Apple Silicon | Ubuntu 24.04+ AMD64 |
| --- | --- | --- |
| Source build and workspace tests | Supported | Supported |
| GitHub release archive | Supported | Supported |
| Standalone server | Supported | Supported |
| Shard and coordinator binaries | Supported | Supported |
| Immutable single-node generation serving | Opt-in preview | Opt-in preview |
| PostgreSQL-led full-replica knowledge cell | Unqualified | Three replicas within the measured scope below |
| [Docker images](INSTALL.md#ax-db-r-container-images) | No native arm64 image | Published Linux AMD64 images |
| Checksum-pinned Ansible artifact | Not applicable | Supported |
| Four-Mac Thunderbolt evidence tooling | Historical experiment | Not applicable |

The native standalone runtime does not imply cluster qualification. The
[Ubuntu AMD64 report](../quality/linux-amd64-knowledge-cell-qualification.md)
used 100,000 vectors of 768 dimensions for retrieval and a separate fixture
of 1,000 vectors and 1,000 edges for generation and failover drills.
The recorded object store was MinIO. Current deployments use SeaweedFS.

The knowledge cell provides full-copy retrieval replicas and read failover; it
does not provide PostgreSQL or SeaweedFS HA. The `generation-postgres` build
feature enables the replica worker, but a feature-enabled binary by itself is
not an HA deployment. See the
[knowledge-serving architecture](../architecture/knowledge-serving.md).

The single-node object-store dependency is SeaweedFS, whose S3 gateway serves
requests **anonymously when it is started without a credential configuration**.
Every deployment must start the gateway with an S3 identity config
(`-s3.config`); an unconfigured gateway is never an acceptable deployment.

See the [market comparison plan](../quality/market-readiness-qualification.md)
for tests beyond this deployment.

## macOS 27+ on Apple Silicon

The repository pins Rust 1.101.0 in `rust-toolchain.toml`; `rustup` installs that
toolchain on the first `cargo` command. Then install the native prerequisites:

```bash
brew install cmake protobuf
./scripts/build-on-mac-arm64.sh
```

The build script verifies `Darwin/arm64`, checks and tests the workspace, and
builds the AX DB-R `akidb` CLI. Optional local text embeddings can use
`scripts/ax_engine_embedding_server.py` with native `ax-engine` model
artifacts.

## Ubuntu 24.04+ on AMD64

Install the native build dependencies:

```bash
sudo apt-get update
sudo apt-get install -y \
  build-essential clang cmake libclang-dev libssl-dev \
  pkg-config protobuf-compiler
```

Then build and test:

```bash
cargo check --workspace --no-default-features
cargo test --workspace
cargo build --release -p ax-db-cli
```

Use an OpenAI-compatible local embedding endpoint when `TextSearch` is
enabled. For enterprise cloud cells, prefer checksum-pinned release archives
and the Ansible knowledge-serving playbooks rather than compiling on each host.

## Cluster qualification

The measured deployment uses Ubuntu AMD64. Qualify Apple Silicon clusters
independently before applying those results.

The coordinator can fan out requests to shards on supported native runtimes.
Independent-shard deployments may run **two or more active-active
coordinators** for entrypoint redundancy (VIP/LB + static peer membership).
That path does **not** provide shard data replication, automatic rebalancing,
or placement. A failed shard host still makes that partition unavailable.
The coordinator also does not forward bearer/workspace metadata to shards.

For agent-facing read HA with generation barriers, use the knowledge-serving
cell (full replicas + gateways), not independent-shard fan-out alone.

The checked-in AMD64 Ansible profile is a qualification environment:

- Ubuntu 24.04+ AMD64 hosts;
- checksum-pinned native artifacts;
- a WireGuard-only AX DB service network;
- rolling health gates and rollback;
- no public AX DB bind;
- `auth.mode=disabled` only inside the explicitly trusted overlay.

See [`deploy/ansible/README.md`](../../deploy/ansible/README.md). Linux ARM64
and Thor cluster automation and release artifacts are intentionally not
published.

The four-shard coordinator profile is separate from the knowledge-serving
replica design. The latter starts with full logical copies on two or three
nodes and a generation-aware AX gateway; it does not relabel independent
hash-routed shards as replicas.

## CI coverage

GitHub Actions exercises:

- workspace tests on macOS 27 ARM64;
- workspace tests on Ubuntu 24.04 AMD64;
- the Apple Silicon build script on macOS 27;
- release builds for macOS Apple Silicon and Linux AMD64;
- the immutable Linux cluster artifact on Ubuntu 24.04 AMD64;
- the real-SeaweedFS immutable generation-serving gate on Ubuntu 24.04 AMD64;
- Ansible syntax checks for knowledge-cell and market-qualification playbooks
  (no live SIFT1M, competitor, or soak execution).

Record operating system, storage, workload, hardware and failure scenarios
with every capacity claim. CI build checks alone cannot establish capacity.
