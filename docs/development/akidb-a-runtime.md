# AkiDB-A host runtime

Use `createAnalyticsRuntime` to share admission limits and optional in-memory
results across requests served by one trusted application. Registered
dataset operations (`analyze` and `profileDataset`) and
[run metrics and profiles](akidb-a-runs.md) also accept the original
host. They do no result caching by default.

## Configure one runtime per owner

```js
import { analyzeRuns, createAnalyticsRuntime } from 'akidb-a';

const runtime = createAnalyticsRuntime({
  max_concurrent: 3,
  max_queued: 13,
  cache_bytes: 8 * 1024 * 1024,
});

async function chart(request, caller, signal) {
  return analyzeRuns(request, runtime.host({
    signal,
    async authorize(plan, active, operation) {
      // Implement this in the host. Pin the approved source through the last read.
      const grant = await authorizeSnapshot(caller, plan, active, operation);
      if (!grant) return null;
      return {
        ...grant,
        reuse: {
          principal_id: caller.id,
          policy_version: grant.policyVersion,
          source_version: grant.sourceVersion,
          data_revision: grant.dataRevision,
        },
      };
    },
  }));
}
```

Set `max_concurrent` to the number of simultaneous requests the owner can
safely serve. A single connection often needs a limit of one. The defaults
are one active request, zero waiting requests and zero cache bytes. Limits
apply only to SDK calls made with that runtime's returned host. The host
continues to enforce DuckDB resource, spill and external access limits.

The SDK validates the request before admission. A full queue returns
`OWNER_BUSY`. Waiters run in arrival order with their original deadline,
including time spent waiting. Cancellation removes a waiter before
authorization. An admitted request holds its slot through authorization,
all partitions and result validation. If the caller cancels or times out,
the owner receives the aborted signal. The caller can return before a slow
owner releases its slot. An owner that ignores cancellation and never
settles can block further admissions and shutdown indefinitely. Have the
owner interrupt native work and settle its promise promptly.

The local CLI owner checks for cancellation after acquiring a statement
and again after binding its parameters. Once execution starts, the owner
interrupts the connection and waits for the native query to settle. It
discards rows if cancellation arrives during conversion and closes the
pending query and result before accepting another read.

The local owner keeps up to two recently used prepared SELECT statements
per read-only connection. The SQL must match exactly and fit in 16,384
UTF-16 code units. Each request still needs a grant. Each read supplies
all positional parameters and runs the query again, even with
`cache_bytes: 0`. The owner clears the bindings after execution and
discards prepared handles on read errors, interrupted execution, direct
calls without a signal, non-SELECT statements and connection shutdown.
This optimization applies to the local driver. An application providing
its own `read` callback manages its own statements.

## Authorize reuse

Result reuse requires both a positive `cache_bytes` limit and a trusted `reuse`
object on the current grant. Omit `reuse` for sensitive, mutable or
unversioned data. Keep identity and policy outside the agent request.
The four fields are nonempty strings of up to 1,024 UTF-16 code units.
Invalid scopes return `ACCESS_DENIED` before SQL. Supply grant metadata as
plain data and `read` as a function bound to the approved snapshot.

A snapshot ID names the version the host approved. A file path can refer
to many successive versions, and a cutoff can stay fixed across corrections.
Keep all reads for a request on one immutable copy or in a transaction that
provides a stable snapshot. Decline the request if the host cannot guarantee
the same authorized version across all partitions.

| Field | Host responsibility |
| --- | --- |
| `principal_id` | Identify the authenticated caller within the workspace. Keep credentials out of the grant. |
| `policy_version` | Change on any change in effective access, including row, column or metric permissions. |
| `source_version` | Identify all approved input relations and any changes in resolution or execution semantics. |
| `data_revision` | Advance on corrections and deletions, even if the snapshot ID and cutoff stay the same. |

After admission the SDK calls `authorize` and checks the fresh grant, source
completeness and request limits before looking up any cached rows. Each
read includes the operation, normalized plan, catalog and operator versions,
workspace, effective grant, complete source metadata, cutoff, SQL and typed
bindings in its identity. The plan includes order, period, time zone,
exactness and budgets. Changing a key requires another owner read. Return
`null` when the principal loses access or a required source is unavailable.

Keys compare text by its exact JavaScript value, including case. A substring
and an equal literal identify the same principal. Object field order is
irrelevant, while array positions and the types of query parameters matter.
For example, `1n`, `1` and `"1"` are distinct bindings. The runtime uses V8
serialization for the stored row copies and counts their actual byte lengths.

The runtime retires the previous policy, source version or data revision
for that workspace, dataset and principal when it sees a change. Denied
access or an incomplete or invalid source clears the runtime cache.
Call `runtime.clear()` on revocation, deletion, correction or owner changes
to invalidate all scopes immediately, including dormant principals. Notify
each process separately. Clearing also prevents active reads from putting
back old entries. To interrupt an already authorized request, abort its
signal. The SDK depends on the host to identify changes and supply a stable
snapshot until its reads settle.

If an older request finishes authorization after the newer version was
evicted or proved too large to cache, the older request still runs against
its approved snapshot. It cannot put that version back in the cache.
The runtime keeps one admission counter for retired versions, so an
overlapping request for a different, untracked scope may also skip reuse.
A fresh request can cache a newly approved version as usual.

## Reuse snapshot checks (1.1)

`analyze` and `profileDataset` validate types, required values, unique keys
and lookups over all authorized rows. On large tables this costs more than
the question itself. A runtime remembers what passed when the grant has a
`reuse` scope. It needs no `cache_bytes`, because it stores no rows.

A check counts for one workspace, dataset, principal, policy version and set
of row constraints, and for one model, snapshot ID, source version and data
revision. The facts and each lookup are remembered separately. Two callers
with different row constraints never share a check, because a key can be
unique among one caller's rows and repeated among another's.

The runtime keeps the newest version of at most 256 scopes. It records a
check only after the whole request succeeds. A failed, cancelled or timed-out
request records nothing. `runtime.clear()`, a denied request and an invalid or
incomplete source discard every check. `authorize` still runs each time.

A reused check trusts the identifiers in the grant. If the facts change under
the same identifiers, the runtime cannot notice. Advance `data_revision` on
every change, or omit `reuse`.

`runtime.health()` reports `checks`, the parts validated, and
`checks_reused`, the parts accepted from an earlier request. See the
[measurements](../quality/akidb-a-acceleration.md).

## Monitor and drain

Every result carries a fresh query ID and elapsed time. `cache` is `hit`
when every read used a cached copy, `miss` when any enabled read missed,
or `disabled` when reuse was unavailable. Result validation and output
limits run again on every hit. Only successful complete requests publish
new entries. Failed, cancelled and timed-out requests discard staged reads.

`runtime.health()` reports state, active and queued counts and peaks,
cumulative queue wait for admitted requests in milliseconds, completed,
failed, refused, cancelled and timed-out requests, individual SQL hits and
misses, capacity evictions, entry count and retained bytes. These counters
have no workspace IDs, principal IDs, SQL text or parameters.

The cache evicts least recently used reads. The byte limit covers serialized
rows and key digests. Oversized batches bypass storage. Allow additional
memory for JavaScript objects, transient serialization, each active
request's staging area and DuckDB itself. The runtime writes no cache files.

For a restart or upgrade, stop routing new traffic and await `runtime.close()`.
The state moves from `ready` through `draining` to `closed`. New calls receive
`OWNER_BUSY` while accepted requests finish. Close the underlying owner
after draining. Open a fresh owner and runtime, verify an authorized result
against an uncached read and resume traffic. A process restart also starts
with an empty cache. The [runtime integration tests](../../products/akidb-a/test/runtime-duckdb.test.mjs)
exercise this handoff using a fresh runtime, a burst of 16 submissions and
same-cutoff corrections and deletions. Run them from `products/akidb-a`.

```sh
node --test test/runtime*.test.mjs
```

## Rehearse an upgrade and rollback

Keep the old package and its approved read route available during an
upgrade. Stop new traffic and drain accepted requests before closing the
old owner. Pin the same immutable input for both versions. Compare the
authorized rows, NULLs, subtotals, total, exact integers and permissions
before routing traffic to the candidate. On mismatch, stop and drain the
candidate, discard its cached results and reopen the old owner. Recheck
the snapshot and current access rules before resuming service. Never
retry a denied request through an older route.

The [upgrade rehearsal](../../products/akidb-a/bench/upgrade.mjs) reads the
released AkiDB-A 0.1.0 compiler from the local Git object for
[AkiDB v2.3.0](https://github.com/defai-digital/akidb/tree/001021e6b4b7065780a3e35b4ec3ed95fc1afa32/products/akidb-a).
It checks the pinned source digest before loading the module. Use a
checkout containing that commit and run from `products/akidb-a`.

```sh
node bench/upgrade.mjs > upgrade.json
```

The rehearsal reopens the same unchanged chart file for the old compiler,
the current SDK and the old compiler again. It verifies the source file
digest after rollback. The 2026-12-16 macOS ARM64 check against 1.0.0-rc.2
matched all 3,378 expected output rows from 100,000 synthetic inputs on
the direct DuckDB route. The candidate tested the existing compiler and the registered
dataset API. A cold request and a reauthorized hit required one catalog
owner read. The next deliberate denial incremented `failed` once, cleared
the cache and did no SQL. This exercise covers an application package
change on one DuckDB version. Storage-format migrations and persisted
refresh state require separate checks.

## Reproduce the load measurement

Run the [load driver](../../products/akidb-a/bench/load.mjs) from
`products/akidb-a` after `npm ci`. Each command writes one JSON document
to standard output. It includes the machine, engine, SDK and query
fingerprints, per-trial diagnostics and samples for every client count.

```sh
node bench/load.mjs > load-direct.json
```

Each route reads a fixed dataset of 100,000 synthetic runs with unique
run IDs and an 80/20 model split. A single query returns the two model
groups and a grand total. Every response must match the known counts and
success rates. Result caching is off. The direct route verifies two DuckDB threads,
a 128 MiB buffer manager limit and disabled spill, extension loading and
external access. The driver configures the AkiDB-A runtime for one active
request and 15 queue slots. These limits apply to this test.

Each of 1, 4, 8 and 16 clients submits another request as soon as the
previous result is checked. There are five fresh processes per client
count, with the order rotated across repetitions. Each process creates
the fixture, warms the owner with one simultaneous wave, then measures
208 requests distributed evenly among the clients. The driver pools 1,040
observations per series and reports nearest-rank p50, p95 and p99.

Latency spans SDK submission through response delivery, including
authorization and waiting. Queue samples use the change in cumulative
wait at each admission. Immediate admissions count as zero. The driver
records observed temporary file bytes before and after each trial. Peak
RSS includes the entire worker process through the measurement, including
setup and native allocations. It can exceed the DuckDB buffer limit.
Failures and cancellations are counted separately and fail verification.
The driver does not inject cancellations. The runtime tests exercise those
paths independently.

### macOS ARM64 results

On 2026-12-16 an Apple M5 Max with 128 GiB of memory completed the 4,160
direct requests with matching results, zero failures, zero cancellations
and zero observed temporary file bytes. The run used Node.js 24.24.0,
DuckDB 2.0.0 and `@duckdb/node-api` 2.0.0-r.1. Latency and queue wait
are in milliseconds.

| Read route | Clients | p50 | p95 | p99 | Queue p95 | Peak RSS, KiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Direct | 1 | 11.78 | 12.93 | 13.46 | 0.00 | 153,296 |
| Direct | 4 | 46.60 | 50.16 | 54.14 | 37.48 | 147,808 |
| Direct | 8 | 93.12 | 100.96 | 106.65 | 88.25 | 145,968 |
| Direct | 16 | 186.04 | 192.92 | 194.49 | 180.83 | 139,088 |

This workload measures a warm local rollup with bounded clients. It does
not establish a production concurrency limit, a matched baseline comparison,
the other dataset scales or the [24-hour platform gate](../product/akidb-a-prd.md#10-proposed-qualification-and-performance-targets).
