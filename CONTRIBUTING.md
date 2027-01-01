# Contributing to AX DB

AX DB includes embedded SQL (AX DB-S), cited retrieval (AX DB-R) and
DuckDB analytics (AX DB-A). Start with the [component guides](docs/README.md)
and the tests for the affected package. Contributions intentionally submitted
for inclusion are governed by the project's [Apache-2.0 license](LICENSE).

## Report a problem

Use the bug template for crashes, installation failures, incorrect updates,
or isolation problems. Use the retrieval-quality template when a query misses
an expected passage or returns an incorrect citation. Include:

- the component, exact release or commit, OS and architecture
- the SQL backend and Cargo features, retrieval profile and SDK, or Node.js and DuckDB versions
- minimal reproduction commands, expected result and actual result
- a small synthetic or redistributable fixture, when possible.

For AX DB-R, run `ax-db doctor --json` for a content-free prerequisite report on a build
that includes the command. It does not upload anything. Inspect any attachment
before sharing it. Do not post tokens, private documents, raw production logs,
private paths, or a database dump. A reproduction using synthetic data is enough.
Report suspected security issues privately as described in the
[security policy](SECURITY.md), through the repository's GitHub
security reporting channel when available; do not publish exploit details or
private data in a public issue. If no private channel is available, request one
without including sensitive details.

## Build and test

AX DB-S has a separate Rust workspace. From the repository root run
`cargo test --locked --manifest-path products/ax-db-s/Cargo.toml`.
See the [AX DB-S release checklist](products/ax-db-s/GA.md),
[feature combinations and engine probes](products/ax-db-s/README.md#qualification),
[Apple Silicon recovery checks](products/ax-db-s/MACOS.md#reproduce)
and [Windows x64 checks](products/ax-db-s/WINDOWS.md#reproduce).

The repository pins Rust 1.101.0 in `rust-toolchain.toml`; CI and the container
images use the same version.

Use Node.js 26 or later for all JavaScript and TypeScript packages. CI uses
Node.js 26. After building the TypeScript SDK, run
`node --test scripts/tests/node-runtime.test.mjs` to check the runtime policy.

For AX DB-A, run the [Node.js, TypeScript and DuckDB checks](products/ax-db-a/README.md#testing).
Check results and permissions before comparing execution time.

AX DB-R supports macOS 27+ Apple Silicon and Ubuntu 24.04+ AMD64. See
[prerequisites and platform limits](docs/platform/SUPPORT.md).

```bash
cargo check --workspace
cargo test -p ax-db-cli
cargo build -p ax-db-cli
python3 scripts/qa_adoption.py --binary target/debug/ax-db
```

The adoption smoke uses a real server and a deterministic local test embedder.
It tests contracts and setup, not semantic model quality. For a real-model
check, follow the [standalone tutorial](docs/development/quickstart.md).

For AX DB-R changes, run the affected crate's tests and the relevant integration
tests. SDK or protocol changes require the TypeScript SDK suite and
`./sdks/check-proto-drift.sh`. Internal gRPC qualification scripts read the
canonical proto using the dependencies in `scripts/requirements-qa-grpc.txt`. Cross-product changes involving Fabric also require a pinned
[Fabric compatibility check](docs/development/fabric-integration.md).
See the [validation index](README.md#validation).

## Turn a failure into a regression

1. Reproduce the failure on an identified revision with a small fixture.
2. Add a behavior test beside the owning code or under `crates/*/tests/`.
3. Show that the test fails before the fix and passes after it.
4. Run related suites and record their commands and results in the PR.
5. Link the issue, fix commit and eventual release; ask the reporter to retest.

For ranking issues, record the query, eligible corpus, expected passage IDs,
filters, model/dimensions, and budget. Keep index-only latency separate from
embedding and full task cost. A useful regression need not include Rust code:
a public fixture and exact expected result can be contributed first.

## Submit a focused pull request

Use imperative commit subjects, such as `Fix citation offsets after reindex`.
Describe the concrete failure, changed behavior, tests, and compatibility or
operational limits. Format only touched Rust files; run Clippy on the affected
scope. Before adding files, run `python3 scripts/check-sensitive-files.py`;
run it again after staging because it examines Git-tracked paths.

Do not commit local databases, credentials, generated QA output, reference
clones, or internal design records. Do not change platform/capacity claims
without qualification evidence. Memory remains experimental and off by default.

Maintainers track reproduction, regression coverage, fix version and reporter
confirmation separately. Stars, downloads and an unreproduced report are not
evidence that a workload is supported or a defect is fixed.

Review adoption monthly using voluntarily shared, still-active external projects,
time to reproduce and fix confirmed defects, and the recorded Fabric lifecycle
results. Keep reporter confirmation separate from maintainer test results.
No automatic telemetry or report submission is needed for this workflow.
