# AkiDB-A host runtime

Use `createAnalyticsRuntime` to share admission limits and enable scoped
reuse across requests served by one trusted application. Registered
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

## Authorize reuse

Reuse requires a trusted `reuse` object on the current grant. Set a positive
`cache_bytes` limit to store results. Registered dataset queries can reuse
snapshot checks with `cache_bytes: 0`. Omit `reuse` when the owner cannot
pin a version with stable data and schema. Keep identity and policy outside
the agent request.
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
completeness and request limits before consulting either store. Return
`null` when the principal loses access or a required source is unavailable.

### Result cache

Each cached read includes the operation, normalized plan, catalog and
operator versions, workspace, effective grant, complete source metadata,
cutoff and typed bindings in its identity. The run route also keys by SQL
text. Catalog queries use the same result identity when the SQL changes
only to omit a verified snapshot check. The plan includes order, period,
time zone, exactness and budgets. Changing a key requires another owner
read.

Keys compare text by its exact JavaScript value, including case. A substring
and an equal literal identify the same principal. Object field order is
irrelevant, while array positions and the types of query parameters matter.
For example, `1n`, `1` and `"1"` are distinct bindings. The runtime uses V8
serialization for the stored row copies and counts their actual byte lengths.

### Snapshot checks

With the runtime and a `reuse` grant, the first `analyze` or
`profileDataset` request checks schema, nullability, temporal values,
grain and relationship cardinality over the applicable authorized rows.
A complete successful response lets the runtime remember the check.
Later requests can reuse it across different metrics, dimensions and
caller filters when their validation identity matches. That identity
includes the registered model definition, workspace, principal, policy
version, host row constraints, relationship set, snapshot ID,
`source_version` and `data_revision`. A query that uses a different
relationship set checks all relations in its own plan. A key can be
unique under one set of host row constraints and repeated under another.
Concurrent first reads can each validate before either has published a check.

On a check hit the SDK sends fresh aggregation SQL when the result cache
does not supply the rows. It still validates the result and enforces the
current authorization and output budgets. Every miss runs the normal
snapshot checks. The runtime holds up to 256 successful check records,
evicts the least recently used and stores no result rows in these records.
An owner must supply an identity that keeps all referenced relations,
including the values returned by any views, stable across requests.

### Invalidation

The runtime retires previous policy, source version or data revision
state for that workspace, dataset and principal when it sees a change.
Changing the registered model or approved snapshot also retires the
previous catalog check identity. Denied access or an incomplete or
invalid source clears both stores.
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

## Monitor and drain

Every result carries a fresh query ID and elapsed time. `cache` is `hit`
when every read used a cached copy, `miss` when any enabled read missed,
or `disabled` when the result cache was unavailable. Result validation and
output limits run again on every hit. Only successful complete requests publish
new entries. Failed, cancelled and timed-out requests discard staged reads.

`runtime.health()` reports state, active and queued counts and peaks,
cumulative queue wait for admitted requests in milliseconds, completed,
failed, refused, cancelled and timed-out requests, individual SQL hits and
misses, capacity evictions, entry count and retained bytes. These counters
have no workspace IDs, principal IDs, SQL text or parameters.

`snapshot_checks` counts successful eligible owner reads that performed a
check. `snapshot_checks_reused` counts successful eligible owner reads
that reused a check. Reading a stored query result increments the result
cache hit counter. `snapshot_check_entries` is the current number of
retained checks.

The result cache evicts least recently used reads. The byte limit covers
serialized rows and key digests. Oversized batches bypass storage. Allow additional
memory for JavaScript objects, transient serialization, each active
request's staging area and DuckDB itself. The runtime writes no cache files.

For a restart or upgrade, stop routing new traffic and await `runtime.close()`.
The state moves from `ready` through `draining` to `closed`. New calls receive
`OWNER_BUSY` while accepted requests finish. Close the underlying owner
after draining. Open a fresh owner and runtime, verify an authorized result
against an uncached read and resume traffic. A process restart also starts
with an empty cache. The [runtime integration tests](../../products/akidb-a/test/runtime-duckdb.test.mjs)
exercise this handoff using a fresh runtime, a burst of 16 submissions and
same-cutoff corrections and deletions. Run them from `products/akidb-a`
with a built AX BI checkout to include its read-only chart operation.

The AX BI database owner also supports writes. Each chart read has its own
transaction, so the tests keep the source data unchanged throughout each
analysis. These checks exercise local compatibility. They do not establish
that AX BI routes production charts through AkiDB-A.

```sh
AX_BI_ROOT="$HOME/code/ax-bi" node --test test/runtime*.test.mjs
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
checkout containing that commit and run from `products/akidb-a`. Omit
`--ax-bi` for the direct route alone.

```sh
AX_BI_ROOT="$HOME/code/ax-bi" node bench/upgrade.mjs --ax-bi > upgrade.json
```

The rehearsal reopens the same unchanged chart file for the old compiler,
the current SDK and the old compiler again. It verifies the source file
digest after rollback. The 2026-12-16 macOS ARM64 check against 1.0.0-rc.2
matched all 3,378 expected output rows from 100,000 synthetic inputs on
both routes. The candidate tested the existing compiler and the registered
dataset API. A cold request and a reauthorized hit required one catalog
owner read. The next deliberate denial incremented `failed` once, cleared
the cache and did no SQL. This exercise covers an application package
change on one DuckDB version. Storage-format migrations and persisted
refresh state require separate checks.

## Measure snapshot-check reuse

From `products/akidb-a`, run the smoke check or the full direct DuckDB
comparison. The full run uses one and five million synthetic catalog rows
and reports latency for validation on every call, reused checks and
equivalent direct SQL. Query result caching stays off. The driver verifies
that different queries can reuse a check and still return the same exact
results as the full-validation path.

```sh
npm run bench:snapshot-checks
npm run --silent bench:snapshot-checks -- --full > snapshot-checks.json
```

The macOS ARM64 run used an Apple M5 Max, DuckDB 2.0.0, two threads, a
1 GiB engine memory limit and zero spill. It verified 100 measured warm
comparisons per size over five fresh files. All outputs matched the
independent results, and each file recorded one successful validation
before reusing its check.

| Input rows | Validation on every call p95 | Reused check p95 | Direct SQL p95 | p95 reduction |
| ---: | ---: | ---: | ---: | ---: |
| 1,000,000 | 31.428 ms | 4.707 ms | 3.582 ms | 85.0% |
| 5,000,000 | 172.149 ms | 14.663 ms | 13.553 ms | 91.5% |

The comparison covers warm reads of a fixed local snapshot. The 1.1
[qualification criteria](../product/akidb-a-prd.md#10-proposed-qualification-and-performance-targets)
also call for compatibility, permission and recovery tests.

## Reproduce the load measurement

Run the [load driver](../../products/akidb-a/bench/load.mjs) from
`products/akidb-a` after `npm ci`. Each command writes one JSON document
to standard output. It includes the machine, engine, SDK and query
fingerprints, per-trial diagnostics and samples for every client count.
The AX BI route requires a local build of AX BI.

```sh
node bench/load.mjs > load-direct.json
AX_BI_ROOT="$HOME/code/ax-bi" node bench/load.mjs --ax-bi > load-ax-bi.json
```

Each route reads a fixed dataset of 100,000 synthetic runs with unique
run IDs and an 80/20 model split. A single query returns the two model
groups and a grand total. Every response must match the known counts and
success rates. Result caching is off. Both routes verify two DuckDB threads,
a 128 MiB buffer manager limit and disabled spill, extension loading and
external access. The driver configures the AkiDB-A runtime for one active
request and 15 queue slots on the direct route, or three active requests
and 13 queue slots on the AX BI route. These limits apply to this test.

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

On 2026-12-16 an Apple M5 Max with 128 GiB of memory completed all 8,320
measured requests with matching results, zero failures, zero cancellations
and zero observed temporary file bytes. The run used Node.js 24.24.0,
DuckDB 2.0.0, `@duckdb/node-api` 2.0.0-r.1 and Arrow 21.2.0 on the AX BI
route. Latency and queue wait are in milliseconds.

| Read route | Clients | p50 | p95 | p99 | Queue p95 | Peak RSS, KiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Direct | 1 | 11.78 | 12.93 | 13.46 | 0.00 | 153,296 |
| Direct | 4 | 46.60 | 50.16 | 54.14 | 37.48 | 147,808 |
| Direct | 8 | 93.12 | 100.96 | 106.65 | 88.25 | 145,968 |
| Direct | 16 | 186.04 | 192.92 | 194.49 | 180.83 | 139,088 |
| AX BI | 1 | 12.31 | 13.13 | 13.83 | 0.00 | 161,728 |
| AX BI | 4 | 18.58 | 19.70 | 22.92 | 5.18 | 194,752 |
| AX BI | 8 | 36.79 | 38.88 | 42.27 | 24.42 | 191,776 |
| AX BI | 16 | 73.69 | 78.34 | 82.26 | 63.81 | 201,024 |

This workload measures a warm local rollup with bounded clients. It does
not establish a production concurrency limit, a matched baseline comparison,
the other dataset scales or the [24-hour platform gate](../product/akidb-a-prd.md#10-proposed-qualification-and-performance-targets).
