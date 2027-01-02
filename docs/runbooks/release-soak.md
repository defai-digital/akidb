# Run the AX DB 4-hour release checks

The [platform release workflow](../../.github/workflows/release.yml) checks
eight original JSON reports before building a release. Each report covers one
uninterrupted 14,400-second workload on one native host. Build time, setup,
recovery checks and separate runs do not count towards the duration.

| Product | Apple Silicon | Ubuntu AMD64 | Windows x64 |
| --- | --- | --- | --- |
| AX DB-A | `darwin-arm64.json` | `linux-x64.json` | `win32-x64.json` |
| AX DB-S | `macos-arm64.json` | `linux-amd64.json` | `windows-x64.json` |
| AX DB-R | `macos-arm64.json` | `linux-amd64.json` | Outside the release matrix |

Use macOS 27 or later on Apple Silicon and Ubuntu 24.04 AMD64.
AX DB-R requires an M2 or newer Mac and also supports later Ubuntu versions.
See the [support matrix](../platform/SUPPORT.md). Keep each host on
power with sleep and scheduled restarts disabled for the run. Use a private
local temporary volume with space for builds, data and live restores.

## Prepare the candidate

Use a clean Git checkout with full history. Freeze each component version,
source and lockfile before collecting reports. If other work will continue
on the same machine, create a separate worktree at the reviewed revision.
For example, with the candidate already checked out, run the following
commands from the repository root.

```sh
git worktree add --detach ../akidb-soak HEAD
cd ../akidb-soak
git rev-parse HEAD
```

Record the printed commit with the private logs. Keep the worktree and its
build directory dedicated to this run. A pull, checkout or local edit that
changes measured inputs can invalidate the run at the final source check.
Preserve all reports and logs outside the worktree before removing it.

Run the remaining commands from the candidate root with Python 3.12 or
later in an isolated environment. Install only the dependencies for the
product under test.

- A needs Node.js 26 or later and the pinned native DuckDB peer.
  Run `npm --prefix products/ax-db-a ci --ignore-scripts --include=dev --include=optional`.
- S and R use the pinned Rust toolchain and locked release builds. Follow
  the [SQL build instructions](../../products/ax-db-s/README.md#platform-coverage)
  or [retrieval prerequisites](../platform/SUPPORT.md).
- R also needs `/bin/ps` and the repository gRPC dependencies. Run
  `python -m pip install -r scripts/requirements-qa-grpc.txt`.

Check the host and installation with a short run first. Select the applicable
commands on each host.

```sh
python -B scripts/release_soak.py run ax-db-a --seconds 15 --output qa-results/smoke-01
python -B scripts/release_soak.py run ax-db-s --seconds 30 --output qa-results/smoke-01
python -B scripts/release_soak.py run ax-db-r --seconds 15 --output qa-results/smoke-01
```

`--seconds` accepts 1–3600 for smoke checks. R accepts `--binary PATH` only
in this mode. Use any whole-hour duration from 1 to 23 hours other than 4
for a rehearsal. Smoke and trial reports set both duration markers to
`false`.

## Check memory and disk use

During a rehearsal, sample the workload process and temporary volume at
regular intervals. Record the time, free space, cumulative bytes written
and memory use privately. Inspect the Node.js worker for A, the native
`soak` executable for S and the `ax-db server` process for R. The Python
launcher alone misses those costs.

S repeatedly commits and restores small databases. Free space can remain
stable while cumulative writes grow. On the intended local volume, measure
the change in the workload's bytes written over a representative interval.
Multiply that change by `86400 / interval_seconds` to estimate daily writes.
Compare this estimate with the storage budget before the full run. Use the
host's disk activity view or the process's `write_bytes` in
`/proc/<pid>/io` on Linux. Keep the same storage and durability settings
for qualification.

Compare A's peak resident set size (RSS) with its heap and the host's
memory pressure. DuckDB's 128 MiB setting applies to the engine. The
process also includes Node.js and native allocations. Investigate sustained
growth before promotion. Use a separate run for profiling that can pause
the worker.

## Measure each native target

Run each applicable command once on a trusted host. On macOS, prefix the
command with `caffeinate -i` to prevent idle sleep. Keep the checkout and
executables unchanged. Allow additional time for building and reopening.

```sh
python -B scripts/release_soak.py run ax-db-a --hours 4 --output qa-results/candidate-01
python -B scripts/release_soak.py run ax-db-s --hours 4 --output qa-results/candidate-01
python -B scripts/release_soak.py run ax-db-r --hours 4 --output qa-results/candidate-01
```

The [runner](../../scripts/release_soak.py) reserves
`<output>/<product>/<version>/<target>.run/` for each attempt. Check
`soak.log` for progress roughly once per minute. Check that all four
profiles advance for S. A successful run writes the adjacent
`<target>.json`. The version comes from the A package manifest, S crate
manifest or R workspace manifest. Preserve the attempt directory, host
details, Git revision and console output privately. After a failure or
interruption, investigate the first error and restart from zero under a
fresh output root. Never splice reports or reuse a failed attempt.

All three workloads reject a progress gap of 30 seconds or more or a
divergence of at least five seconds between wall and monotonic time.

- **A** uses the [embedded mixed workload](../development/ax-db-a-soak.md)
  and its SDK, workload and native engine digests. The runner preserves the
  original v4 report byte for byte.
- **S** runs [four SQL profiles](../../products/ax-db-s/GA.md#sustained-load)
  concurrently with a 20 ms writer pause. Each writer must keep committing.
  Each observer must keep reading and completing live restores. Reopened
  counters must match every acknowledged commit. The separate 72-hour
  exercise remains available.
- **R** runs one isolated loopback server with synthetic eight-dimensional
  vectors. It updates two workspaces and probes deletion every minute.
  Each wave checks readiness, isolation, current metadata and vector results.
  Alternating lexical and graph queries verify expansion, context budgets,
  source text and citations. The runner samples memory and data size, records
  wave latency, then reopens the same store and checks retrieval and deletion.
  This covers mutable standalone retrieval. Cluster, capacity, embedding
  quality and experimental memory require separate evidence.

## Extended 24-hour testing

Run `--hours 24` on any applicable native target for additional stability
testing. Use a separate evidence root, for example `qa-results/extended-01`.
If you collect the full extended matrix, verify it with
`python -B scripts/release_soak.py verify --hours 24 --evidence qa-results/extended-01`.
Extended receipts remain separate from the four-hour release reports.

## Use GitHub Actions runners

Dispatch [AX DB native qualification](../../.github/workflows/native-qualification.yml)
from `main` for smoke checks or four-hour reports. It uses standard runners
for Analytics and SQL on all three platforms and for Retrieval on Ubuntu.
Pin the release candidate before dispatching four-hour jobs. The workflow
uploads only the original report and retains its product and version paths.
Review the workflow record and downloaded file before using it as evidence.

The hosted `xcode-27` image runs macOS 27 on Apple Silicon for A and S.
For Retrieval, use a Mac with macOS 27 or later and M2 or newer. The trusted
[self-hosted workflow](../../.github/workflows/self-hosted.yml) accepts
`retrieval-preflight` to verify the OS, chip and build prerequisites and
`retrieval-4h` to collect a report. Both qualification workflows run on
demand. The tag workflow still verifies the assembled reports before release.

## Verify and review

Collect the eight unchanged JSON files under one root, preserving each
`<product>/<version>/<target>.json` path. Verification needs Git, Python
and Node.js. It reads the checkout and reports offline.

```sh
python -B scripts/release_soak.py verify --evidence qa-results/candidate-01
```

Check the printed SHA-256 digests against the trusted originals. The
verifier reruns A's native matrix verifier. For S and R the measured
revision must be the checkout or an ancestor with identical product and
qualification inputs. This permits a later commit containing the reviewed
reports. A version or input change requires fresh evidence for the affected
product. A file passing consistency checks still needs independent review
of its origin, native execution and suitability for public distribution.

Commit only the reviewed JSON reports under `docs/quality/evidence/` with
the same relative paths. From the proposed release checkout, run
`python -B scripts/verify_release.py`. For v3.0.0 only, this verifies the
unchanged reports against the full history at `690a419` and checks that
the measured inputs have only the reviewed version edits. The
[platform matrix](../platform/SUPPORT.md#four-hour-native-qualification)
shows the actual measured versions. Other releases use the direct
verifier above. The platform tag workflow
uses this command even when the analytics package is a prerelease.

Duration is one release condition. Before promoting A to stable, run
`node products/ax-db-a/bench/noise-evaluation.mjs --require-targets`.
The release job requires the full [held-out evaluation](../quality/ax-db-a-noise-evaluation.md)
to reach 85% precision and 80% recall for effects of at least four noise
standard deviations. Also check platform CI, recovery, upgrade and rollback,
package installation, provenance and outstanding severe issues before release.
