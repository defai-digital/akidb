# AX DB-A embedded workload soak

The [soak driver](../../products/ax-db-a/bench/soak.mjs) exercises the
local Node SDK, read-only DuckDB route and private
[run materialization](ax-db-a-refresh.md) in a single process. It uses
temporary synthetic data. It needs no credentials, remote services
or network access during execution.

## Prepare an isolated copy

Keep development work separate from the files under measurement. From
the repository root at the selected commit, record the full commit ID and
create a new archive. The archive contains the source, lockfile, test
fixtures, driver and verifier. The smaller chart starter omits these tools.

```sh
git rev-parse HEAD
git archive --format=zip --output=akidb-a-qualification.zip HEAD products/ax-db-a docs/development/ax-db-a-soak.md docs/product/ax-db-a-prd.md docs/quality/ax-db-a-1.1-rc.md
```

Check the archive's SHA-256 on each machine against the original. Extract
into a new directory outside other Node projects. In `products/ax-db-a`
run `npm ci --ignore-scripts --include=dev --include=optional` on each
target with Node.js 26 or later. This step needs registry access or the
correct cached packages for the host. Never copy an installed native
binding between platforms.

## Run a smoke check

From `products/ax-db-a`, confirm the driver and verifier can run before
reserving a machine for a full day. The [runner](../../products/ax-db-a/scripts/run-soak.mjs)
uses the same driver and verifier on all three platforms. Choose a new
output directory under an existing parent for every attempt.

```sh
node scripts/run-soak.mjs --seconds 10 --output smoke-01
```

Each run directory holds `soak.json` for driver output, `soak.log` for
progress and diagnostics, `inspection.json` for the verifier summary after
a zero driver exit, and `result.json` for both exit statuses and signals.
Retain the whole directory. The runner rejects an existing directory.
Accept a completed run only when the result records zero for both exit
statuses and the inspection matches the receipt. On macOS and Linux,
the first interrupt lets the driver finish its failure report. A second
interrupt forces the child to stop. A forced stop may leave incomplete
evidence. Start a new attempt in a fresh directory.

Compare `before.sdk_sha256` with the package receipt from the same checkout.
The current driver emits `embedded-run-soak-v4`. This version exercises
two-branch diagnosis at every scheduled probe. Keep older receipts with
their original driver and source revision. The inspector checks native
binary identity and the delay after the final wave, including the checks
introduced by v3.
For the distribution build, require `pinned_engine: true` in the report
and the inspection summary. The upgrade and smoke reports must agree on
the native package, source ID and both file hashes.

`--seconds` accepts an integer from 1 to 3600. Every such result is
marked `mode: "smoke"` and both completion markers set to `false`. The duration is a
minimum. Even a short run must finish a cold and a warm wave. A smoke run checks
the driver, permissions and installed dependencies. It cannot satisfy the
[4-hour platform requirement](../product/ax-db-a-prd.md).

For a longer rehearsal use `--hours` with an integer from 1 to 23.
For example, this command measures an eight-hour trial.

```sh
node bench/soak.mjs --hours 8 --progress > trial-soak.json
```

The report uses `mode: "trial"` and both completion markers set to `false` even if the
trial runs longer than requested. Repeat the full candidate command below
for platform evidence.

On a Mac laptop, connect power and leave the lid open. For a local
rehearsal, the following command prevents idle system sleep while the
driver runs. Closing the lid can still interrupt the workload.

```sh
caffeinate -i node bench/soak.mjs --hours 1 --progress > trial.json 2> trial.log
node scripts/qualify-soak.mjs --inspect trial.json
```

If the driver reports `failure: "clock-continuity"`, check the wave
gap and clock drift. The driver requires `max_wave_gap_ms < 30000`
and a difference of less than 5,000 ms between wall and monotonic
elapsed time at each wave.
Check the host sleep and wake history against the last progress entry.
Preserve the failed receipt and log, fix the interruption and start a
fresh run with new filenames. Never combine elapsed time across runs.

## Identify the loaded engine

The [native check](../../products/ax-db-a/scripts/native-engine.mjs)
queries DuckDB for its source ID and version. It requires a single mapped
`duckdb.node` that agrees with the module cache and a single mapped engine
library from that package. It hashes both files in bounded chunks and
records only the target, source ID and two SHA-256 values in
`before.versions.native`. Neither installation paths nor the Node diagnostic
report are written to the receipt. The driver repeats the file checks at
every probe and at shutdown. Keep the installed packages immutable throughout.

Smoke and trial runs can inspect a locally rebuilt library with a Git source
ID of 8 to 40 lowercase hexadecimal characters. A different source or binary
must appear as `pinned_engine: false`, even if the version string matches.
Inspect different builds for the same platform in separate invocations.
The duration gate always requires the distribution build. It checks each
target against the [binary hashes](../../products/ax-db-a/scripts/native-pins.json)
and their matching lockfile integrity records without loading a local peer.

To audit or update these hashes, download the eight `@duckdb/node-bindings-*`
archives from their exact `resolved` URLs in `package-lock.json`. Preserve
the archive basenames. From `products/ax-db-a`, run the following offline
with Python 3.11 or later. It verifies the compressed SHA-512 integrity
before reading either file from each tar archive.

```sh
python3 scripts/native-pins.py /path/to/archives > regenerated.json
diff -u scripts/native-pins.json regenerated.json
```

Review the source ID returned by the new engine when changing dependency
versions. Retain independent verification of the lockfile and the source
revision. File hashes alone cannot authenticate a report.

## Run a candidate

Freeze the candidate files. Use a private local temporary directory with
SQLite locking and hard-link support. Keep the machine awake, on stable
power and on a stable clock. Run once on each claimed native platform
using the same candidate and driver. Choose a fresh report file per host.
The driver checks for macOS 27 or later on arm64, Ubuntu 24.04 on x64
with the glibc binding, or Windows on x64 before the timed workload.

```sh
node scripts/run-soak.mjs --hours 4 --output candidate-01
```

Keep the process alive on each machine for four hours. Use a persistent
local operator session or task supervisor if the connection may close.
For example, on macOS run `caffeinate -i node scripts/run-soak.mjs --hours
4 --output candidate-01` from an open session on AC power. Confirm
that `soak.log` starts recording progress before leaving the host.
For direct driver invocations, keep standard error separate. Progress
and Node.js warnings would invalidate JSON on standard output if merged.

Use `--hours 4` for the release matrix. For extended testing, run
`--hours 24` with a separate output directory and use `--hours 24` with
`qualify-soak.mjs` to verify that matrix.
The runner enables driver progress, which emits aggregate counters
approximately once per minute. Starting a new process starts a new
measurement. Do not concatenate partial runs.

## Work exercised

* Each wave submits four requests through one active slot and three
  waiting slots. The target interval is 100 ms. Two requests use
  case-sensitive workspace IDs over case-insensitive SQL columns with the
  same public snapshot. They must return distinct, known rows. Each hit
  still requires authorization. The first wave after a policy change
  must miss both cache entries.
* The other two requests always read DuckDB. They check a 10,000-run
  rollup with known group and grand totals and a daily profile with
  corrected revisions. The driver checks the observed two-thread,
  128 MiB, zero-spill DuckDB settings and disables external access and
  extension loading through the [direct host](../../products/ax-db-a/test/support/duckdb.mjs).
  The SDK cache is capped at 64 KiB. Wave latency uses a fixed-size histogram.
* On the first wave and every minute, a probe checks an expected
  authorization timeout, six delivery positions, a correction, duplicate,
  tombstone, reactivation and a missing change feed. It compares every
  published result with a fresh DuckDB query at the same cutoff.
  Each probe checks two snapshot rebuilds and four incremental updates.
* Each probe runs an exact two-branch revenue diagnosis with a regional
  breakdown and channel-level contributions within the two largest
  regions. It reconciles the root change of USD 5.20, both subtrees and
  their separate evidence pairs. The replay follows an authorized lookup
  of the second branch's evidence. Both sessions must have matching result
  fingerprints and distinct query IDs across sixteen actual reads. Revoking
  access to the second branch must prevent another replay before any read.
  The fixture includes precision beyond the safe integer range, an excluded
  row and a separate workspace. The driver fingerprints the probe source.
* The probe cancels a staged update and denies another during the final
  authorization. The prior published result must still agree in both cases.
  Reopening the chart must reject a different principal and return the
  committed result on authorized replay. The materialization file is
  capped at 1 MiB. Separate [recovery tests](../../products/ax-db-a/test/refresh.test.mjs)
  cover child process exits. The soak keeps its own process alive.

## Inspect the evidence

Require all of the following before accepting a local candidate run.

1. The process exited with code zero and returned valid JSON with
   `mode: "candidate-4h"`, `verified: true`, `completed_4h: true`,
   `unchanged: true` and `closed: true`.
2. Both `elapsed_wall_ms` and `elapsed_monotonic_ms` reached 14,400,000 milliseconds.
   The clocks stayed within five seconds and each checked wave finished
   within 30 seconds of the previous one. The difference between
   `elapsed_monotonic_ms` and `last_wave_end_ms` must be below 30 seconds.
   Setup and teardown are excluded
   from these durations. The measurement includes pacing and recovery probes.
3. The `before` and `after` manifests match. The driver also samples them
   at each probe. Compare `sdk_sha256` across platforms for the actual
   SDK source, command-line entry point, declarations, package metadata
   and lockfile. Verify `package_lock_sha256` and compare the driver and
   fixture hashes too. A missing required file fails the manifest check.
   The combined `sha256` includes `process.versions`, SQLite, DuckDB,
   Node API versions and the native identity, which may differ by host.
4. Confirm the reported OS, kernel, process architecture, device model,
   processor and memory against the intended host. The driver reads
   product names from the local OS. If a device model is unavailable,
   record it separately. Retain separate
   provisioning evidence for native execution. Machine telemetry alone
   cannot rule out translation, emulation or virtualization.
5. Verify the expected probe counts and the successful runtime drain.
   A deliberately cancelled update, denied publication and forced timeout
   are counted separately. Unexpected failures, queue refusals, timeouts,
   data mismatches or policy violations invalidate the run.

The report includes the raw sum of sequential wave durations, histogram
p50, p95, p99 and maximum wave latency, aggregate CPU time, peak process RSS,
sampled heap and store sizes, counters and observed limits. It omits
workspace names, principal IDs, row values, SQL, absolute paths and raw
exceptions. Controlled failures return a nonzero status and a failure
phase. A missing report, interrupted run or changed manifest requires a
fresh run after investigation. A passing report establishes evidence for
this local route only. Review the remaining release criteria, including
upgrades, recovery and outstanding defects, separately.

## Verify receipts against the checkout

Use the [offline verifier](../../products/ax-db-a/scripts/qualify-soak.mjs)
in the same checkout. For a single smoke, trial or complete report, inspect
its consistency without issuing a platform verdict.

```sh
node scripts/qualify-soak.mjs --inspect trial-soak.json
```

Probe counting starts at time zero. A one-hour trial can include a
61st probe if the driver starts another wave at or after the hour.
The verifier uses `last_wave_end_ms` to bound the number of probes.
Crossing the hour during the final pacing delay cannot add a probe.
The verifier itself is in the file manifest. Inspect historical reports
from their recorded revision and collect fresh reports for promotion.

For the duration check supply one full report per native target. The
verifier checks case-sensitive file hashes, dependency versions, start and
end times, elapsed durations, resource settings, numeric types, counters,
whether the recorded wave gaps can cover the elapsed time, interruptions
and repeated platform identities. It checks engine version syntax and CPU
accounting. It also checks that the recorded raw sum lies between the
minimum and maximum times permitted by the histogram bins, percentile
ranks and elapsed time. The two authorized workspaces should each retain
one cache entry.
Replacing a policy revision does not require a capacity eviction in this
workload. Aggregate queue time is bounded by three waiting callers during
the active waves. The verifier fails with a nonzero status on a
missing platform or a short run. Use UTF-8 JSON files. On Windows use
`cmd.exe` for redirection to avoid PowerShell versions that write UTF-16.

```sh
node scripts/qualify-soak.mjs macos.json ubuntu.json windows.json
```

This checks consistency of operator-provided reports. Keep the original
job logs and authenticate their source separately. The verifier cannot
establish native execution or trust in the reporting machine.

## Bind a stable release to its reports

The platform release job runs the following packaging check from
`products/ax-db-a`. Choose an empty output directory for a local rehearsal.

```sh
npm run test:pack -- --release --output dist
```

For the 3.0.0 version alignment, use a clean checkout with full Git history
and Python 3.12 or later. The [release check](../../scripts/verify_release.py)
revalidates the original 1.1.0 reports, compares the measured inputs and
preserves their hashes. The package receipt names the measured version
in `native_duration_basis`. Its `sdk_sha256` covers the installed 3.0.0 SDK.

For other stable SDK versions, the [packager](../../products/ax-db-a/scripts/verify-package.mjs)
requires three trusted, original JSON reports in
`docs/quality/evidence/akidb-a/<sdk-version>/` at the release revision.
Use the SDK version from `package.json`. Name the files `darwin-arm64.json`,
`linux-x64.json` and `win32-x64.json`. Review the reports for public
distribution and verify their provenance before committing them.
Changing package metadata, including the version, changes the SDK hash.
Run the full duration checks on the exact source intended for promotion.

The [release check](../../products/ax-db-a/scripts/release-durations.mjs)
compares the matrix SDK digest with the installed package, checks each
filename against the reported platform and records the SHA-256 of each
original report under `native_duration_sha256` in the package receipt.
Prerelease SDKs skip this package check and omit the field. Ordinary
development packing without `--release` continues to work without duration
reports. The [platform tag workflow](../runbooks/release-soak.md) separately
requires the complete eight-report matrix, including these three originals.

## Rehearse upgrades on the same candidate

From a repository checkout with the release history available locally,
run `npm run test:reference` and `npm run --silent check:upgrade`.
The [compatibility test](../../products/ax-db-a/test/upgrade-compatibility.test.mjs)
checks the pinned v2.5.0 source tree and the SHA-256 of its runtime files
before loading it in a private temporary directory. It tests a format-1
SQLite materialization in both directions, including read-only reopen,
incremental changes, corrections, duplicate delivery, deletion and
principal isolation. Both SDKs must agree with independently expected
chart rows, decimal rollups, windows and profiles.

The separate count compiler rehearsal reads the v2.3.0 blob, switches
to the current catalog and back, and verifies the source file stayed
unchanged. Its JSON receipt includes the candidate SDK and lockfile
hashes and the native identity. CI compares the SDK fingerprint with
the installed package and the exact engine with the smoke run. These
checks share the installed Node.js, SQLite and DuckDB implementations.
Replacing the native engines requires its own compatibility evaluation.
