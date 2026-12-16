# AkiDB-A line-item chart qualification

On 2026-12-16 AkiDB-A matched the reference SQL at SF1 and SF10 using
both direct DuckDB reads and the read-only chart operation in a local
AX BI build. Each comparison covered four groups, one count and four
exact decimal sums per group. The test checks compatibility and makes
no claim about production use in AX BI.
This internal correctness check uses a chart derived from TPC-H Q1.
It carries no TPC certification or performance claim.

## Method

The [driver](../../products/akidb-a/bench/tpch.mjs) calls the DuckDB
[TPC-H generator](https://duckdb.org/docs/2.0/core_extensions/tpch)
at the requested scale. The DuckDB documentation describes differences
from the official specification. Reference SQL groups original `lineitem`
rows shipped through 1998-09-02 by return flag and line status. It counts
lines and sums quantity, extended price, price after discount and charge
including tax. This chart omits Q1’s averages.

An offline preparation step writes these inputs to a separate DuckDB
database. It assigns each order to `hash(order_id) % (32 × SF)` and sorts
by segment so DuckDB can skip unrelated row groups. The generator closes
before either read route opens the chart file. The AX BI database owner
can also write, and each chart read runs in its own transaction. The
driver keeps the staged data unchanged across all segment reads so every
request sees the same version.

Each host authorizes a separate `analyze` call per segment with a typed
equality constraint. The registered grain is workspace, order ID and line number.
An order always stays within a single segment. The driver combines only
additive measures, using integers at fixed decimal scales of 2, 2, 4 and 6.
It checks every resulting value against the original unpartitioned SQL.

## Results

| Measure | SF1 | SF10 |
| --- | ---: | ---: |
| Generated line items | 6,001,215 | 59,986,052 |
| Lines through the cutoff | 5,916,591 | 59,142,609 |
| Segments per route | 32 | 320 |
| Rows per segment | 184,918–189,321 | 184,622–190,336 |
| Generator database bytes | 280,244,224 | 2,826,711,040 |
| Chart database bytes | 116,142,080 | 1,153,445,888 |
| Generate data, ms | 1,407.60 | 12,970.16 |
| Prepare chart, ms | 320.55 | 4,377.17 |
| Reference SQL on generator, ms | 14.68 | 119.91 |
| SDK over direct DuckDB, ms | 354.18 | 3,776.72 |
| SDK over AX BI, ms | 358.84 | 3,881.71 |
| Whole process peak RSS, KiB | 1,466,704 | 5,701,152 |

These are elapsed times from one successful check per scale on an Apple
M5 Max with 128 GiB of memory, macOS ARM64, Darwin 27.2.0, Node.js
24.24.0, DuckDB 2.0.0, `@duckdb/node-api` 2.0.0-r.1 and Arrow 21.2.0.
Generation used four threads, a 4 GiB buffer limit and a private temporary
directory capped at 16 GiB. The reference ran one statement before staging.
Each SDK time covers the entire sequence of validated segment requests and
the exact merge. Direct ran first, so AX BI may benefit from warm OS pages.
The different inputs, limits and work per route rule out a speed comparison.
Peak RSS includes generation, staging and both read routes.

Each read route checked two threads, a 128 MiB buffer limit, zero spill
allowance, disabled external access and automatic extension loading, and locked
configuration. Neither read host registered the generator functions.
The result cache stayed off. The first SF10 attempt timed out on AX BI
during a documented machine sleep. Repeating the full test while preventing
idle sleep passed with the original 30-second per-request limit. All SF10
attempts produced identical reference values. A separate SF1 setup attempt
received HTTP 302 from the extension repository. The same signed core
installation succeeded on retry. Installation time is outside the measured
generation interval.

## Reproduce

Run from `products/akidb-a` after `npm ci`. A built AX BI checkout enables
the second read path. Omit `--ax-bi` to exercise direct DuckDB alone.
Keep the machine awake and allow space for both databases and temporary
files. JSON on standard output includes version and SQL digests, reference
values, per-route rows, observed limits, durations and file sizes.

```sh
AX_BI_ROOT="$HOME/code/ax-bi" node bench/tpch.mjs --generate --sf 1 --ax-bi > tpch-sf1.json
AX_BI_ROOT="$HOME/code/ax-bi" node bench/tpch.mjs --generate --sf 10 --ax-bi > tpch-sf10.json
```

The explicit `--generate` flag permits a network download of DuckDB’s
[signed core extension](https://duckdb.org/docs/2.0/extensions/installing_extensions)
into a new private temporary directory. Only the generator installs and
loads it. The driver disables unsigned and community extensions, verifies
the installation path and removes its own generator, chart, extension and
temporary files on completion. The application hosts need no extension or
network access for these reads.
