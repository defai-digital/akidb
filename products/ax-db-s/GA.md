# AX DB-S 1.0.0 release and support scope

The 1.0 contract covers the Rust library, SQLite WAL and managed Turso MVCC.
One application process owns a local database. Multiple connections in that
process can write. Use a single session per worker and trusted SQL. The
[public beta in AX DB v2.3.0](https://github.com/defai-digital/ax-db/releases/tag/v2.3.0)
is the upgrade baseline. Starting with v3.0.0, the SQL package shares the platform version.

[AX DB v2.4.1](https://github.com/defai-digital/ax-db/releases/tag/v2.4.1)
packages the 1.0.0 Rust API and [native diagnostics](README.md#platform-coverage).
[AX DB v2.5.0](https://github.com/defai-digital/ax-db/releases/tag/v2.5.0)
ships the 1.0.1 patch with managed immediate batch admission. See the
[contended writer workload](QUALIFICATION.md#managed-immediate-batches).
[AX DB v2.6.2](https://github.com/defai-digital/ax-db/releases/tag/v2.6.2)
packages AX DB-S 1.2.0 with `Session::is_discarded` and a concurrency regression
test for cancellation and resumption during a write conflict.
[AX DB v2.6.3](https://github.com/defai-digital/ax-db/releases/tag/v2.6.3)
packages AX DB-S 1.2.1 and pins Turso MVCC to the maintained 0.8.4 fork.
See the [fork adoption record](../../docs/adr/0004-maintained-engine-forks.md)
for the revision and platform qualification.
Verify the distribution on each deployment target. The measurements below
identify the specific builds and platforms tested.

## Implementation order

1. Stabilize the feature names and existing Rust entry points. Check a
   downstream Cargo consumer using the beta feature spelling and another
   using the 1.0 name. Keep the pinned engines and file formats.
2. Separate first use from normal startup. Support opening an existing
   database without creating an empty replacement. Restore verified,
   standalone snapshots to unused paths without opening the originals for
   writing. Exercise both engines with damaged inputs and failed restores.
3. Coordinate managed migrations and active operations. Make the
   immediate writer policy available to the application as a whole through
   a shared handle. Test schema changes, conflict handling, cancellation,
   trigger effects and deferred violations.
4. Rehearse upgrade and rollback with the released beta. Run the same
   recovery and workload checks on macOS arm64, Windows x64 and Linux
   AMD64. Test the actual source archive and the diagnostic binaries.
5. Review the results for the selected revision. Keep the public download
   version separate from the version in the working tree until publication.
   Recheck the downloaded archives, checksums and build provenance after
   publication.

## What 1.x applications can depend on

The [engine selection decision](../../docs/adr/0005-ax-db-s-engine-selection.md)
recommends SQLite WAL for general application state and explicit MVCC
selection for measured independent-row concurrency. Both engines, the
existing default feature set and their public Rust APIs remain supported
throughout 1.x.

The supported application surface includes the documented root-level Rust
entry points, managed sessions, transaction guards, statements, cursors
and the backup and interchange operations. Keep the legacy feature and
module names working during 1.x. The pinned engine versions expose driver
types in the API. Review changes to those types as compatibility changes.
Run the downstream and previous-version fixtures before any engine update.
The public API lives in the standalone Rust workspace. The application
chooses its own compatible dependencies. Check its lockfile as well as the
package lock. `connect_native` exposes upstream behavior for trusted
tools. Diagnostic JSON, benchmark helpers and internal paths are outside
the Rust compatibility commitment.

A write acknowledgement covers a successful commit. Recheck the durable
outcome after a commit interrupted by cancellation or an I/O error.
A restored file is a new database at the backup point. Rolling back software
means restoring a pre-upgrade backup with the older version and reconciling
later writes separately. Retain the original database and all its journals
until the application has verified the resulting data.

SQLite writes serialize. MVCC uses snapshot isolation for concurrent writers
on schemas without foreign keys. A main-schema foreign key serializes managed
writers. Use immediate transactions for decisions involving multiple rows.
Schedule schema changes with traffic stopped. Raw Turso operations are for
engine tools and remain outside the managed transaction contract.

## Platform evidence

On 2026-12-15 the [three-platform package run](https://github.com/defai-digital/ax-db/actions/runs/49505934134)
passed for [`3ad2e9e`](https://github.com/defai-digital/ax-db/commit/3ad2e9ed08c92ea2f53e5317423236ea4593b64d).
The following results cover the 1.0.0 source and CI artifacts at that
revision. Each row includes the default and SQLite-only
test suites, one additional legacy-feature test and a 30-second workload.

| Hosted runner | Default tests | SQLite-only tests | Legacy check | Workload commits | Live restores |
| --- | ---: | ---: | ---: | ---: | ---: |
| macOS 26.7.3 arm64 | 127 | 31 | 1 | 4,299 | 60 |
| Ubuntu 24.04.5 AMD64 | 126 | 30 | 1 | 20,280 | 60 |
| Windows Server 2025 x64, MSVC | 132 | 33 | 1 | 1,185 | 21 |

Both engines passed clean and interrupted upgrades from 0.3.0, backup
verification, restore, destination protection and rollback on each runner.
Every workload passed the reopen and counter checks. The machines differ.
Use these counts for correctness checks only.

Each diagnostic ZIP recorded 40 forced exits, 2,580 acknowledged commits
recovered and 30 incomplete journal copies checked. No uncommitted change
was visible. Each recovered database accepted a subsequent write. The
ZIP checksums, executable hashes, versions, target names and commits were
verified after download. The source archive matched two local builds and
all 41 files matched Git at the recorded revision.

The downloaded macOS and Linux diagnostics each passed a second set of
40 recovery checks with 2,580 acknowledged commits. The macOS run used
local APFS. The Linux run extracted the ZIP as an unprivileged user on
ext4 in an emulated x86-64 guest. The Windows ZIP was checked for
integrity after download. Its execution results come from the build job.

| Target | Additional evidence and limits |
| --- | --- |
| macOS arm64 | [Local APFS qualification](MACOS.md#local-apfs-runs-for-100) used macOS 27.2.1. The hosted run covered 26.7.3. The declared deployment target is 26.0. |
| Ubuntu AMD64 | Native package tests are listed above. The independent guest tests below used emulation. |
| Windows x64 | [Separate MSVC checks](WINDOWS.md#100-source) covered both feature sets. Windows 11 on local NTFS still needs a run on the selected revision. |

Repeat packaging for the release revision. Verify the actual downloads,
signing status and build provenance separately from these CI results.

### Additional local checks

The local [`1416bc0`](https://github.com/defai-digital/ax-db/commit/1416bc01516b34b75de2bae71cbcbb7eaf848051)
and hosted `3ad2e9e` SQL source trees differ only in the README. Their
Rust code, test and qualification inputs match. The AMD64 Ubuntu guest
under QEMU passed 123 default, 30 SQLite-only and 19 legacy tests excluding
documentation. A separate emulated run recovered 5,160 acknowledged
transactions across 80 forced exits and checked 60 incomplete journal
copies. Its two-minute workload made 37,929 commits and verified 216 live
restores.

An Ubuntu 24.04.5 ARM64 guest passed 126 default tests including
documentation, 30 SQLite-only tests and 19 legacy-feature tests. It passed
the 0.3.0 upgrade and a 90-second workload with 25,649 commits and 172 live
restores. The Linux distribution target remains AMD64.

On macOS the README examples built and ran as separate Cargo
applications with the default, SQLite-only, `mvcc` and `turso-preview`
feature sets. A second build used each application's locked dependencies.
The upgrade runner also accepted the source from the 0.1.0 and 0.2.1 tags.

## Sustained load

For a platform release, collect [24 continuous hours per native target](../../docs/runbooks/release-soak.md)
using the repository runner. It requires progress from every writer, observer
and restore path. The standalone commands below also support active-time
measurements. Add `--continuous` to enforce the same gap and clock checks.

The [macOS 1.0.0 workload](MACOS.md#four-hours-of-active-load) completed
four hours of active testing across a host sleep and wake. Every reopened
writer counter matched its acknowledged commits. The table in that report
separates results by profile.

Run [the workload](examples/soak.rs) from the SQL package on the target
volume. Use a new receipt path for each run. Python 3.9+, Cargo and the
default build prerequisites are required. Set the OS temporary directory
to a private, writable local volume before launching. The runner does
not open an application database.

```sh
python3 -B scripts/qualify-soak.py --seconds 60 --output smoke.json
python3 -B scripts/qualify-soak.py --seconds 14400 --pause-ms 40 --output four-hours.json
python3 -B scripts/qualify-soak.py --seconds 259200 --pause-ms 20 --output three-days.json
```

Each of four profiles runs four writers and one observer. The profiles
cover SQLite WAL, MVCC with independent updates, immediate MVCC and MVCC
with foreign keys. Each writer updates two counters in one transaction.
Failed constraints and explicit rollbacks must expose neither change.
The observer checks monotonic snapshots and live restores. After reopening,
the per-writer counters must match acknowledged commits. The runner audits
SQLite files and MVCC exports with SQLite integrity and foreign key checks.
The report includes the elapsed duration, workload counts, lockfile, source
and executable digests. A run that fails or exits early produces no passing
receipt. Compare `elapsed_seconds` with the UTC start and finish times.
On macOS a process can resume after sleep and finish its requested active
time. Report that run separately from uninterrupted load.

## Acceptance checks

| Area | Required observation |
| --- | --- |
| Build | Locked default and SQLite-only tests pass on each target. macOS also covers system SQLite and fullfsync. The old feature spelling and the new one both build. |
| Transactions | Conflicts preserve atomicity. Managed statements cannot bypass transaction control. Parent and child races never leave an orphan. A canceled operation cannot authorize a later unchecked commit. |
| Recovery | Every acknowledged transaction survives process exit. No partial write is visible. The recovered database passes integrity checks and accepts another write. |
| Backups | Verify the exact staged snapshot. Reject broken foreign keys, incomplete copies and occupied destinations. Check the original after each rejected operation. |
| Upgrades | Open the previous release's committed state after clean shutdown and abrupt exit. Restore both generations of backups. Check the older binary can still use its own backup. |
| Applications | Exercise sustained writes, concurrent reads, rejected constraints, explicit rollback, live backups, reopen and independent SQLite verification. Record the elapsed time and successful operations. |
| Packaging | Match source and binary hashes to the selected revision. Check the source extraction, diagnostic ZIPs and release notes before promoting downloads. |

## Preparing a release

Run the [workspace checks](README.md#qualification), [upgrade rehearsal](README.md#upgrading-from-030)
and the sustained workload on the selected revision. The three-platform
package workflow repeats the legacy-feature test, upgrade from 0.3.0,
30-second workload and diagnostic checks on each runner. The packager
checks the ZIP entries and metadata against its inputs, extracts the
executable, verifies its digest and repeats the two-engine checks before
writing the archive checksum. Match the logged digest to the executable
in the download. Preserve the receipts for the intended release revision.

From a clean repository checkout, use `python3 -B scripts/package-ax-db-s.py source`
to prepare the standalone source archive and checksum. The native targets
are `macos-arm64`, `windows-x64` and `linux-amd64`. Choose a fresh output
directory for each invocation. The Linux packaging job also creates the
source archive. It relocates both engine dependency paths to the bundled
`vendor/turso` directory. Check the extracted tree with
`python3 -B scripts/verify-vendor.py`, verify the licenses,
run the tests after extracting it, check the ZIP manifest and verify the
extracted tool on each platform. Separate the release announcement from
the version change in Cargo. After publication verify the downloaded
checksums and provenance for the release revision.

## Limits and follow-up qualification

Keep measured durations and operating systems explicit. Record an extended
72-hour workload separately from CI smoke tests. A Windows Server run does
not establish workstation coverage. Track Windows 11 on local NTFS separately.
Report Authenticode, Developer ID signing and notarization only for the
specific diagnostic binaries verified. Application owners build the library
from source and sign their own applications.

No physical power interruption, failing device, shared network filesystem,
simultaneous MVCC use by independent processes or general serializable
isolation guarantee is included. Separate-process tests cover owner
exclusion and takeover after close or process death. The SQLite file format
applies to the SQLite backend and SQLite exports. Use explicit conversion
to move data across engines. See the [application guide](README.md) and
[engine evaluation](QUALIFICATION.md) for the supported SQL subset.
