# AkiDB-S 1.0.0 release plan

The 1.0 contract covers the Rust library, SQLite WAL and managed Turso MVCC.
One application process owns a local database. Multiple connections in that
process can write. Use a single session per worker and trusted SQL. The
[public beta in AkiDB v2.3.0](https://github.com/defai-digital/akidb/releases/tag/v2.3.0)
is the upgrade baseline. The SQL package and the parent repository have
separate versions.

The source version identifies the intended Rust API. Public GA promotion
requires inspecting the final distribution on each advertised platform.
Until then the public release remains the version linked above.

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

The 1.0.0 source and release process are under qualification. These are
local observations from 2026-12-15. Published 0.3.0 downloads have
separate results. A cross-build establishes compilation. Run the candidate
on the target OS and filesystem before advertising a tested distribution.

| Target | 1.0.0 evidence | Still to verify |
| --- | --- | --- |
| macOS 26+ arm64 | [Native APFS runs](MACOS.md#local-apfs-runs-for-100) on macOS 27.2.1 covered eight configurations, two volume types, process interruption and upgrades. | The minimum OS runtime and the final distributed archive on the selected revision. |
| Ubuntu 24.04 AMD64 | Ubuntu 24.04.5 under QEMU passed 123 dual-engine, 30 SQLite-only and 19 legacy-feature tests. Both engines upgraded from 0.3.0 after clean and interrupted shutdown. | Native AMD64 execution of the selected revision and distribution checks. |
| Windows x64 | [Cross-build](WINDOWS.md#100-source) of the GNU test executables and examples. | Native MSVC, Windows 11 on NTFS and the final distribution checks. |

The Ubuntu AMD64 binaries were cross-compiled on an ARM64 Ubuntu VM. Counts
exclude Rust documentation tests. The isolated AMD64 test environment
used SQLite CLI 3.45.1. Across 80 process exits all 5,160 acknowledged
transactions were recovered and 60 incomplete journal copies were checked.
A separate two-minute application run made 45,334 commits and verified
224 live restores. This run measures correctness under emulation.

As a separate portability check, a native-architecture Ubuntu 24.04.5
ARM64 guest passed 126 default tests including documentation, 30
SQLite-only tests and 19 legacy-feature tests. It also passed the 0.3.0
upgrade and a 90-second run with 45,386 commits and 180 live restores.
The Linux distribution target remains AMD64.

On macOS the README examples built and ran as separate Cargo
applications with the default, SQLite-only, `mvcc` and `turso-preview`
feature sets. A second build used each application's locked dependencies.
The upgrade runner also accepted the source from the 0.1.0 and 0.2.1 tags.

## Sustained load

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
and executable digests. A failed or interrupted run produces no passing
receipt. Keep the system awake when measuring continuous wall time.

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
30-second workload and diagnostic checks on each runner. Preserve the
receipts and match the revision and version to the intended release.

From a clean repository checkout, use `python3 -B scripts/package-akidb-s.py source`
to prepare the standalone source archive and checksum. The native targets
are `macos-arm64`, `windows-x64` and `linux-amd64`. Choose a fresh output
directory for each invocation. The Linux packaging job also creates the
source archive. Check the source against the tracked tree and license,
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
