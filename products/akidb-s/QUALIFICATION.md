# AkiDB-S engine evaluation

[AkiDB-S 1.0.0](README.md) embeds SQLite WAL and Turso MVCC.
The [release plan](GA.md) distinguishes the 1.0.0 source checks from
earlier measurements. See the [macOS](MACOS.md) and [Windows](WINDOWS.md)
records for platform details. Timings from the 2026-12-13 comparison
apply to those specific builds and workloads. The probes use native
connections to exercise the engines directly. Measure [managed sessions](README.md#using-managed-sessions)
separately with the constraints and transaction sizes of the application.

## 1.0.0 application behavior

The default managed writer policy uses snapshot isolation on schemas
without foreign keys. The optional immediate policy reserves the writer
before the transaction's reads. Configure all participants consistently.
On schemas with foreign keys both policies serialize managed writes.
The [foreign key optimization](#managed-foreign-keys-in-040-dev1) from
the development build is included. There is no general serializability
claim or change to either engine's file format.

Schema changes now acquire exclusive access across managed opens of
the same file. An active cursor or transaction can return a busy error
to the migration. This closes the gap between checking foreign key
metadata and starting a write. Native connections are outside this
coordination. Verify and restore offline snapshots using the [backup
APIs](README.md#migration-and-recovery). Use the [workload runner](GA.md#sustained-load)
to check the combined application path.

## Decision

The concurrent backend uses the pinned Turso 0.8.4 Rust driver. It
committed independent updates to the adjacent fixture rows, rejected the
overlapping same-row update, recovered acknowledged writes and produced a
restorable native backup. The SQLite WAL backend provides direct access
to the working file with stock SQLite tools. SQLite BEGIN CONCURRENT
and HC-tree were evaluated only for comparison.

A [later packaging run](https://github.com/defai-digital/akidb/actions/runs/49176857919)
exposed a narrow recovery failure during checkpoint on macOS. AkiDB-S
0.2.1 adds a guarded reopen for this case. See the
[reproduction and results](MACOS.md#interrupted-checkpoint-regression).
The comparative timings below predate this change.

## Behavior

The following probes ran on 2026-12-13 using Rust 1.100.1 release builds
on macOS 27.2.1, Apple M5 Max, local APFS and the system `sqlite3` 3.54.0.

| Engine | Adjacent keys | Same key | Read both rows, update different rows | Native backup and restore | Stock `sqlite3` |
| --- | --- | --- | --- | --- | --- |
| SQLite 3.55.0, WAL | Blocked at begin | Blocked at begin | Blocked at begin | Passed | Opened database and read-only snapshot |
| SQLite BEGIN CONCURRENT 3.55.0, WAL | Conflict at commit | Conflict at commit | Conflict at commit | Passed | Opened database and read-only snapshot |
| HC-tree 3.54.0 | Both committed | Conflict at commit | Conflict at commit | Unsupported | Rejected database |
| Turso 0.8.4, MVCC | Both committed | Conflict during update | Both committed | Passed | Rejected native files. Opened the read-only SQLite export. |

The two writer connections overlap deterministically. Two small integer
rows start on a single SQLite leaf page. A separate reader sees neither a
dirty write nor a changed snapshot after the writer commits. A fresh read
sees the commit. The probe checks rollback of two updates and checks the
exact contents of both the backup and a subsequently changed source.

The shared-read case exposes **write skew** on Turso. Two decisions based
on the same old values can both commit. This matters even with
`foreign_keys=ON`. An explicit `BEGIN CONCURRENT` parent deletion and
child insertion both committed in a reproduction, leaving an orphan.
In 0.2.1 a connection chooses its transaction default when opened. A
session retained across the first foreign key migration can therefore keep
its old concurrent default. Explicit concurrent SQL can also bypass it.

In 0.3.0 managed transactions inspect the current schema at each
begin. Foreign keys select `BEGIN IMMEDIATE` for the whole database.
The [managed tests](tests/managed.rs) warm two sessions before a migration,
check contention after it, and verify that a cached insert cannot add an
orphan after the parent deletion. They also exercise immediate decisions
on a schema without foreign keys. The [interchange tests](tests/interchange.rs)
check that both backup APIs refuse to publish invalid references.
The [process tests](tests/process.rs) exercise a separate reader while the
owner is idle, while a write is pending and after the owner closes.
Keep a single MVCC owner and avoid native writers in managed applications.

### Managed foreign keys in 0.3.0

Serializing writers alone leaves gaps. In a single connection using the
native Turso 0.8.4 driver, deleting a parent succeeded when its child
referenced it through an `INTEGER PRIMARY KEY` alias. A partial child
index excluding the referenced row, different column affinities and
different collations also reproduced missed references. The
[foreign key suite](tests/foreign_keys.rs) tests the final rows before
commit across standalone writes, scripts, guards, callbacks and batches.
It checks rollback after a schema change and compares valid exports
with stock SQLite. The [session suite](tests/managed.rs) also checks
that a prepared statement interrupted by contention cannot hide the next
successful write from another reader or a reopened database. It retries
the same cached statement with a different binding. Further cases check
that a result method mismatch cannot persist a rejected operation and
that a standalone `query_row` with no returned row rolls back a BEFORE
trigger's write. Both cases failed on an FK-free schema before the fix.

The tests also remove and recreate a referenced key in the same script,
mix immediate and deferred constraints in both declaration orders and
exercise stored and temporary triggers. The
[replacement limits](README.md#parent-key-updates) are intentional.
On a restricted parent, a managed write may be refused even when SQLite
would accept it. The suite does not establish identical SQL semantics.

Budget for a scan of each immediate relationship after each managed write
and a full check at commit. On an Apple M5 Max with macOS 27.2.1 and local
APFS, the [code entering 0.3.0](https://github.com/defai-digital/akidb/commit/1f68c8f05f7cf42da6bdce988741680278952b1f)
produced these transaction times in a release build.

| Child rows | One update | Ten updates in one transaction |
| ---: | ---: | ---: |
| 0 | 0.55 ms | 0.81 ms |
| 1,000 | 1.33 ms | 4.69 ms |
| 10,000 | 8.27 ms | 41.87 ms |
| 50,000 | 39.18 ms | 211.21 ms |

Each value is the median of three rounds of eleven timed calls to
`with_transaction`, including connection setup. Each round reports its
median. One unindexed child references each integer parent key. Each
update increments a counter in a third table. Adding an index on the
child key still took 244.89 ms for ten updates at 50,000 rows in this
test. Check the cost on your own schema. The native engine throughput
comparison below excludes managed checks.

### Managed foreign keys in 0.4.0-dev.1

The development build keeps validation results inside one managed writer
transaction. The first write checks all immediate references. A later
write to an unrelated table can reuse that result when both the main and
temporary schemas have no triggers. Changes to a parent or child still
check all immediate relationships, including the effects of cascades.
Commit checks deferred keys and any immediate keys without a current
result. A failed or interrupted write invalidates the earlier result.
Schema scripts rebuild their checks after DDL. The schema cache shares
only metadata between transactions.

The [scan-count tests](src/foreign_keys.rs) check the amount of work
without relying on timing. In a transaction with twelve independent
updates and one immediate and one deferred reference, each relationship
is scanned once. The [integration tests](tests/foreign_keys.rs) then
exercise parent deletion, cascades, temporary triggers, deferred failure
and an existing orphan introduced between transactions.

On 2026-12-15 the [same benchmark](examples/managed_fk_cost.rs) ran
against the published 0.3.0 archive and 0.4.0-dev.1 on an Apple M5 Max,
macOS 27.2.1, local APFS and Rust 1.100.1. Each update increments a
counter unrelated to the single immediate reference. No triggers are
present. Each measurement includes connection setup, all updates and
commit through `with_transaction`, using the default release profile.

| Child rows | Child key index | Updates per transaction | 0.3.0 | 0.4.0-dev.1 |
| ---: | --- | ---: | ---: | ---: |
| 0 | No | 10 | 0.99 ms | 0.94 ms |
| 1,000 | No | 10 | 6.10 ms | 1.34 ms |
| 10,000 | No | 10 | 51.77 ms | 5.52 ms |
| 50,000 | No | 1 | 46.00 ms | 23.12 ms |
| 50,000 | No | 10 | 249.75 ms | 23.65 ms |
| 50,000 | Yes | 1 | 55.43 ms | 28.72 ms |
| 50,000 | Yes | 10 | 300.50 ms | 29.25 ms |

Each value is the median of three round medians, with eleven transactions
per round. The two builds alternated which one ran first. The remaining
scan still grows with the number of child rows. These measurements cover
one writer and do not predict throughput for related table updates or
workloads with triggers.

Run this from the development package. For the beta comparison, copy
`examples/managed_fk_cost.rs` into the `examples/` directory of a fresh
0.3.0 source extraction and run the same command there.

```sh
cargo run --locked --release --example managed_fk_cost
```

### Explicit rowid references

The current check uses a left join when a single child column explicitly
references an inline `INTEGER PRIMARY KEY` rowid alias. It still scans the
child table, skips null child keys and compares with the parent's affinity.
Implicit references, composite keys and other parent definitions keep the
correlated check. The [regression tests](tests/foreign_keys.rs) cover
numeric text, fractional values, blobs, signed integer limits and rollback
when an existing orphan is found.

On the [automatic batch test machine](#automatic-batches-under-contention),
the [foreign key benchmark](examples/managed_fk_cost.rs) compared this
check with `c34e415`. With 50,000 child rows, a transaction containing
one unrelated update fell from 23.07 to 15.12 ms without a child index
and from 26.77 to 20.55 ms with the index. These times include connection
setup and commit. Each is the median of four round medians, with eleven
transactions per round and alternating build order.

### Other engines

SQLite BEGIN CONCURRENT validates pages read by a transaction, which
explains the conflict on adjacent rows. The HC-tree prototype excludes
the SQLite backup API. The initial backup attempt terminated the probe
process, so the harness skips that operation. The engine documentation
describes further limits on crash recovery.

- [SQLite BEGIN CONCURRENT](https://sqlite.org/hctree/doc/begin-concurrent/doc/begin_concurrent.md)
- [HC-tree prototype and limits](https://sqlite.org/hctree/doc/hctree/doc/hctree/index.html)
- [Turso transactions](https://docs.turso.tech/sql-reference/statements/transactions)

## Durability and portability

In the original `recover pending` comparison, the child commits 64
transactions, each inserting a distinct pair of rows. It updates one
row and inserts a new row in another open
transaction, then sends a witness to the parent. The parent terminates
the child with SIGKILL. The test requires all 128 exact committed values,
no extra rows, `integrity_check = ok`, and a successful new write that
survives another reopen. All four engines passed this process-kill test.

For the two library backends, the process-kill test also passed 20 cycles
per engine on macOS. A separate one-time test forcibly stopped an isolated
Linux ARM64 VM while both children were in the witnessed state. After
restart a separate Rust application reopened the files from the guest's
local storage. Both recovered all 128 rows, excluded the pending changes,
passed integrity checks and persisted another update. This VM stop
left the host and its storage powered on.

The original library tests and SQLite/Turso probes also passed on Ubuntu
24.04 ARM64 and under x86-64 Linux emulation with the Ubuntu `sqlite3`
3.45.1 tool. The [Ubuntu 24.04.5 x86-64 CI run](https://github.com/defai-digital/akidb/actions/runs/49120281433/job/151099776222)
then passed 51 dual-engine and 22 SQLite-only tests, both engine probes,
four recovery phases per engine, and the three workloads.
The [Apple Silicon suite](MACOS.md#acceptance-checks)
subsequently exercised both selected backends during commit and checkpoint,
after acknowledgement, and with truncated journal copies. Physical power
loss, media faults, and multiple application processes remain unqualified.

## Workloads

The table gives medians of five runs per engine and writer count. Each
writer commits 5,000 one-row increments in each workload. In Disjoint,
writer keys are spaced 16 rows apart in a table with a 512-byte padding
column. In Hot, every writer updates key 1. Mixed adds one reader to
Disjoint. The reader runs 5,000 transactions, comparing two reads of key 1
with a scheduler yield between them. All workers start at a barrier and
the reader can finish earlier or later than the writers. Each run verifies
the aggregate and per-key totals.

Both drivers cache prepared statements. Throughput uses the interval from
the first to the last operation in the corresponding writer or reader
group. Latency includes failed attempts and backoff. The harness sets
`busy_timeout=0` to expose individual conflicts and uses a five-second
retry budget per logical transaction. The library's normal busy timeout is
five seconds. These figures measure the underlying connection APIs with
persistent workers, excluding session setup and the batch convenience API.

| Engine | Writers | Disjoint tx/s | Hot tx/s | Mixed write tx/s | Hot retries | Mixed write p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| SQLite WAL | 1 | 28,492 | 22,197 | 10,310 | 0 | 0.0532 ms |
| SQLite WAL | 4 | 9,198 | 8,991 | 9,064 | 888 | 0.0422 ms |
| BEGIN CONCURRENT | 1 | 10,802 | 8,718 | 26,485 | 0 | 0.0537 ms |
| BEGIN CONCURRENT | 4 | 11,151 | 13,216 | 9,892 | 241 | 0.0422 ms |
| HC-tree | 1 | 213,042 | 211,795 | 161,655 | 0 | 0.0123 ms |
| HC-tree | 4 | 294,913 | 218,374 | 280,166 | 100 | 0.0254 ms |
| Turso MVCC | 1 | 20,230 | 20,326 | 19,625 | 0 | 0.0625 ms |
| Turso MVCC | 4 | 49,551 | 19,934 | 48,670 | 1,723 | 0.0975 ms |

Every worker verifies `synchronous=FULL` and foreign-key enforcement.
The storage and checkpoint implementations differ. HC-tree reports the
generic journal mode `delete`, so the harness separately checks its
`hct_npageset` pragma. Its upstream durability limits make its figures
informational. Small-fixture results vary with the machine, storage
latency and scheduling. They do not set a release throughput threshold.

### Managed immediate batches

On an Apple M5 Max with macOS 27.3, local APFS and Rust 1.100.1,
the [managed batch workload](examples/managed_hotpath.rs) compared the
1.0.0 release revision `e050f3b` with the in-process batch queue. Both
builds used Turso 0.8.4 and `synchronous=FULL`. Each worker submitted 50
transactions with up to 20 retries. A transaction updates a counter and
inserts an audit row. Hot uses the same counter for every worker, and
Disjoint assigns each worker its own counter. Each run checks the
counters, audit rows and database integrity after reopening.

| Workload | Workers | 1.0.0 commits/s | Queued commits/s | 1.0.0 p99 | Queued p99 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Hot | 1 | 1,844 | 1,779 | 0.68 ms | 0.74 ms |
| Hot | 16 | 1,057 | 1,820 | 129 ms | 9.9 ms |
| Hot | 64 | 564 | 1,795 | 1,898 ms | 40.8 ms |
| Disjoint | 64 | 537 | 1,799 | 1,922 ms | 45.4 ms |

Each value is the median of three runs per build, alternating which
build ran first. Both builds committed all requests in these immediate
policy runs. Latency includes queueing and retries. The improvement
applies to callers already using `WritePolicy::Immediate` with
`write_batch`. In the automatic-policy hot workload, the unmodified
release exhausted the retry budget for 728 to 1,466 of 3,200 requests
per run. The queue introduced in `67b1d93` covered only immediate batches.

```sh
cargo run --locked --release --example managed_hotpath -- immediate hot 64 50 20
```

### Automatic batches under contention

On 2026-12-17 the [managed batch workload](examples/managed_hotpath.rs)
compared `c34e415` with the updated queue on an Apple M5 Max running
macOS 27.3 on local APFS. Both used Rust 1.100.1 release builds, Turso
0.8.4 and `synchronous=FULL`. Each worker submitted 50 batches with up
to 20 retries, except the single writer, which submitted 200. Each
batch incremented a counter and inserted an audit row. After reopening,
the benchmark verified the counters, audit counts and database integrity.

Throughput and p99 are medians of eight runs per build, alternating which
ran first. Throughput counts successful commits over the full run. The
p99 covers successful calls including queueing and backoff. Exhausted
counts give the range of requests that ran out of retries per run.
All rows use `Automatic` except the final `Immediate` control.

| Workload | Writers | Before commits/s | After commits/s | Before p99 | After p99 | Exhausted before | Exhausted after |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Same row | 64 | 106 | 1,142 | 713.27 ms | 147.94 ms | 936–1,477 | 0 |
| Separate rows | 64 | 1,478 | 1,574 | 93.55 ms | 88.93 ms | 0 | 0 |
| Same row with FK | 64 | 346 | 1,135 | 2,839.11 ms | 76.66 ms | 0 | 0 |
| Mixed | 32 | 1,375 | 1,918 | 137.46 ms | 81.77 ms | 5–15 | 0 |
| One writer | 1 | 1,339 | 1,351 | 1.16 ms | 1.09 ms | 0 | 0 |
| Immediate control | 64 | 1,298 | 1,397 | 130.20 ms | 109.64 ms | 0 | 0 |

In Mixed, 16 workers shared one counter and 16 used separate counters.
The p99 for the shared counter fell from 179.46 to 89.88 ms, while the
p99 for the separate counters rose from 18.57 to 48.54 ms. The FK case
used an empty child table to require a writer reservation without
growing the reference scan. Its p50 rose from 1.40 to 57.26 ms as more
callers waited their turn. Host load varied during the runs. The updated
same-row p99 reached 1.57 seconds in the slowest run. A long-running
writer can still exhaust another caller's retries.

For the baseline, copy this revision's `examples/managed_hotpath.rs` to
the same location in a clean checkout of `c34e415`. Run these commands
from each package directory.

```sh
cargo run --locked --release --example managed_hotpath -- automatic hot 64 50 20
cargo run --locked --release --example managed_hotpath -- automatic disjoint 64 50 20
cargo run --locked --release --example managed_hotpath -- automatic hot-fk 64 50 20
cargo run --locked --release --example managed_hotpath -- automatic mixed 32 50 20
cargo run --locked --release --example managed_hotpath -- automatic hot 1 200 20
cargo run --locked --release --example managed_hotpath -- immediate hot 64 50 20
```

### Repeated statements and mixed writes

On 2026-12-17, a second comparison used `54e1f9e` as the baseline.
Both revisions ran on an Apple M5 Max with macOS 27.3, local APFS,
Rust 1.100.1, Turso 0.8.4 and `synchronous=FULL`. The measurements below
use paired release builds. Each build ran first equally often. The
before and after columns are medians per build.

The [managed input example](examples/managed_inputs.rs) times one
zero-retry batch or 4,000 warmed `query_row` calls on a prepared
statement. It excludes input construction and separate reopen checks.
The long SQL adds comments to keep the slot layout and query plan the
same. The example checks every stored value, including every BLOB
byte, after reopening. Each build had one warm-up and 24 measured runs.

| Operation | Count | SQL bytes | Before | After |
| --- | ---: | ---: | ---: | ---: |
| Integer inserts | 800 | 33 | 3.47 ms | 3.19 ms |
| Point lookups | 4,000 | 36 | 5.49 ms | 5.21 ms |
| Integer inserts | 800 | 4,161 | 6.10 ms | 4.05 ms |
| Point lookups | 4,000 | 4,164 | 12.11 ms | 8.32 ms |
| 256 KiB BLOB inserts | 128 | 33 | 49.47 ms | 47.76 ms |

In a separate allocation check, moving the inputs of a zero-retry
batch into the driver saved about one payload copy. For 128 BLOBs of
256 KiB each, peak additional live Rust allocations fell from 94.0 MiB
to 62.0 MiB. The check counted requested bytes through the Rust global
allocator from the start of `write_batch`, after constructing the input,
over six paired runs. It excludes C allocations, process overhead and
the file cache. With another attempt available, an uncontended batch
kept the original values for possible replay and saw no peak reduction
in the 64 × 128 KiB control.

Copy `examples/managed_inputs.rs` into the same directory in the
baseline checkout. Use a separate Cargo target directory per revision.
From each package directory, run the example with the default features.

```sh
cargo run --locked --release --example managed_inputs
```

The [contention example](examples/managed_hotpath.rs) uses the same
update and audit transaction as the previous comparison. Each writer
submitted 50 batches with up to 20 retries. Half the mixed writers
shared a counter and the others each had their own. Latencies cover
successful calls, including queueing and retries. Each run checked
the counters, audit counts and database integrity after reopening.
Each mixed workload and the foreign-key and immediate controls used
24 pairs. The other two workloads used eight pairs each. All rows
use `Automatic` except the `Immediate` control.

The updated queue gives waiting writers 2 ms before allowing up to
eight more first attempts when conflicting batches are a minority.
These attempts need at least three retries available. More conflicts
or a final retry suspend access to the extra slots.

| Workload | Writers | Before commits/s | After commits/s | Before p99 | After p99 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Mixed | 32 | 2,566 | 2,763 | 60.74 ms | 50.87 ms |
| Mixed | 64 | 2,394 | 2,450 | 153.60 ms | 107.14 ms |
| Same row | 64 | 1,636 | 1,613 | 90.78 ms | 93.47 ms |
| Separate rows | 64 | 1,753 | 1,717 | 73.98 ms | 72.36 ms |
| Same row with FK | 64 | 1,606 | 1,641 | 78.89 ms | 48.36 ms |
| Immediate control | 64 | 1,751 | 1,747 | 50.67 ms | 45.15 ms |

With 32 writers, p99 for separate rows went from 36.28 to 20.17 ms.
For the shared row it went from 64.41 to 67.68 ms. With 64 writers,
the corresponding changes were 94.64 to 81.15 ms and 174.65 to 114.42 ms.
Overall p50 changed from 3.62 to 3.49 ms with 32 writers and from
10.14 to 8.98 ms with 64. The updated build had higher throughput in
16 of 24 pairs with 32 writers and 16 of 24 with 64.

Two latency improvements held across both run orders. The separate
rows at 32 writers and the overall workload at 64 writers each had
lower p99 in 20 of 24 pairs. The median changes within pairs were
−44.6% and −24.1%, respectively. The overall p99 at 32 writers was
more sensitive to order. Its median change was −19.8% when the
baseline ran first and +4.6% when the updated build ran first.
The foreign-key p99 also varied widely. The median change within
pairs was only −3.3% despite the larger gap between column medians.

Each build committed all 320,000 requests in the table. The highest
single-run p99 across these workloads was 2.04 s before and 1.57 s
after. A long-held writer or a low retry limit can still exhaust the
budget.

Host load varied. The table retains all runs. A separate check ran
alongside a four-profile soak. It placed one build between two runs
of the other, alternating the order across eight groups per mixed
workload. The two runs of the same executable differed in throughput
by a median of 77.5% at 32 writers and 7.8% at 64, relative to their
mean. This check cannot separate the effects of background activity
from variation in the workload itself.

Use the commands in the preceding section for the controls. To
measure both mixed sizes, run the following in each package directory.

```sh
cargo run --locked --release --example managed_hotpath -- automatic mixed 32 50 20
cargo run --locked --release --example managed_hotpath -- automatic mixed 64 50 20
```

### Registered snapshot reads

In the same environment, a Python client made sequential MCP calls
over stdio to SQLite-only release builds with `bundled,interfaces`.
The times include the transport and client JSON checks. They exclude
startup, snapshot creation and warm-up. Each result is the median of
six per-run p50 values per build. The byte limit was 256 KiB.

| Workload | Calls per run | Before | After |
| --- | ---: | ---: | ---: |
| Primary key lookup | 400 | 88.3 µs | 46.1 µs |
| 64 rows with a 1 KiB BLOB each | 24 | 492.8 µs | 437.2 µs |
| Reject three 90,000-byte BLOBs | 40 | 224.3 µs | 133.2 µs |

The lookup returned an integer key and a title from a 128-row table.
Page reads returned those columns and a BLOB, ordered by key. The
over-limit query selected three `zeroblob(90000)` values. The client
checked every response. Builds exposing `sqlite_stmt` or lacking a
usable module inventory open a fresh connection per read and may
have different results. These timings do not measure gRPC or CLI
process startup.

## Reproduce

Run from the AkiDB-S package directory, either `products/akidb-s/` in the
repository or an extracted source archive. Each invocation creates temporary files and
writes JSON to standard output. `AKIDB_S_SQLITE3` can select a specific
stock CLI. A missing tool appears as `tool_not_installed` in the report.
The CI checks require successful read-only checks of the SQLite backup
and the Turso export. The pinned Rust crates are listed in `Cargo.lock`.
`turso_header_version` comes from the engine's SQL function on the open
file and describes the file header. The driver version is pinned separately.

```sh
manifest="$PWD/Cargo.toml"
cargo build --release --locked --manifest-path "$manifest" --example qualification
runner="${CARGO_TARGET_DIR:-$PWD/target}/release/examples/qualification"

evaluate_engine() {
  "$1" "$2" probe
  "$1" "$2" recover pending
  for writers in 1 4; do
    for run in 1 2 3 4 5; do
      "$1" "$2" benchmark "$writers" 5000
    done
  done
}

evaluate_engine "$runner" sqlite
evaluate_engine "$runner" turso
```

To compare the two research branches, build their pinned libraries in
separate directories and link the same Rust harness against each one.
Run the following in the same shell with `make`, a C toolchain, `curl` and
`tar` installed. Verify the linked `sqlite_source_id()` in the output.
The expected BEGIN CONCURRENT Fossil hash is
`4d70c58142d87645bd41c9fdaccc31f740154dbfc01f495076e5116687b9890c`.
The HC-tree hash is the revision in the URL.

```sh
scratch="$(mktemp -d)"
mkdir "$scratch/begin-concurrent" "$scratch/hctree"
curl -fsSL https://codeload.github.com/sqlite/sqlite/tar.gz/13368b37fe605165ca8ed27b9a0518cd2ce88e6f |
  tar -xz --strip-components=1 -C "$scratch/begin-concurrent"
curl -fsSL 'https://sqlite.org/hctree/tarball/hctree.tar.gz?r=4e1b1c9fe9aebcdfbd31d94fb83c9962f697fc5b2eb8532ea7516067acb6c038' |
  tar -xz --strip-components=1 -C "$scratch/hctree"

for engine in begin-concurrent hctree; do
  (
    set -e
    source_dir="$scratch/$engine"
    cd "$source_dir"
    ./configure --disable-tcl
    make libsqlite3.a
    export SQLITE3_LIB_DIR="$source_dir" SQLITE3_INCLUDE_DIR="$source_dir"
    export SQLITE3_NO_PKG_CONFIG=1 SQLITE3_STATIC=1 CARGO_TARGET_DIR="$scratch/$engine-target"
    cargo build --release --locked --manifest-path "$manifest" --no-default-features \
      --example qualification
    evaluate_engine "$CARGO_TARGET_DIR/release/examples/qualification" "$engine"
  )
done
```

Record the platform, filesystem, Rust version, engine IDs, SQLite tool
version and JSON for every release evaluation.
