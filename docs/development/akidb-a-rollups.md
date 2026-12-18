# AkiDB-A rollups

**1.1.0-rc.3, optional** · A rollup stores totals for chosen dimensions, for
example sales per region and day. Later questions read a few thousand stored
rows instead of every fact. The SDK uses a rollup only when it proves the
same answer. Otherwise it reads the facts.

Nothing uses a rollup until you declare it, build it and add its receipt to
the grant. Start with [reused checks](akidb-a-runtime.md#reuse-snapshot-checks-11),
which answered the questions a rollup can serve in 4 to 11 ms over a million
facts. Rollups missed their [speed target](../quality/akidb-a-acceleration.md)
at that size and gain more on larger tables.

## Declare and build

Add the rollup to the dataset definition. Changing the model changes its
identity, so the old rollup stops matching.

```js
const model = registerDataset({
  ...definition,
  rollups: { daily: { version: 1, dimensions: ['region', 'status', 'day'], metrics: ['orders', 'sales'] } },
});
```

Building needs a host that can write. The grant supplies `reuse` and a
`transaction` function. The SDK validates the facts, creates one table and
checks its size inside that transaction.

```js
const receipt = await buildRollup(model, {
  rollup: 'daily', budget: { max_rows: 100_000, timeout_ms: 60_000 },
  replaces: previous ? [previous] : [], // an earlier receipt for this same rollup
}, {
  authorize: plan => ({
    ...grantFor(plan), reuse,
    async transaction(work, signal) {
      await run('BEGIN');
      try {
        const value = await work(execute);
        await run('COMMIT');
        return value;
      } catch (error) {
        await run('ROLLBACK');
        throw error;
      }
    },
  }),
});
```

`execute(sql, bindings, signal)` follows the rules for `read`. Store the
receipt with your snapshot record once the call returns. It is plain JSON.
A failed or cancelled build leaves earlier tables unchanged. If the process
dies after the commit and before you store the receipt, build again: the same
input writes the same table name.

The table is `main.akidb_a_<identity>` in the host's database. It holds
aggregated data for one row policy. Protect it like the facts, and drop it
when you delete or correct them.

## Use it

Add the receipts to the grant with the same `reuse` scope.

```js
return { ...grant, reuse, rollups: [receipt] };
```

| `acceleration` in the result | Meaning |
| --- | --- |
| `{ rollup: 'daily', version: 1 }` | The rollup answered. |
| `{ rollup: null, reason: 'NO_MATCH' }` | No rollup can prove this answer. |
| `{ rollup: null, reason: 'STALE' }` | A rollup fits but belongs to other data, policy, caller or model. |
| `{ rollup: null, reason: 'UNAVAILABLE' }` | The table is missing or damaged. |
| `{ rollup: null, reason: 'NOT_BUILT' }` | The grant lists no receipts. |

In every case without a rollup the facts answer. Rows, schema, warnings and
source versions are the same either way.

A rollup matches when it stores every group key, filter dimension and metric
part, and the period falls on its time buckets. Days add up to weeks, months,
quarters and years. Months add up to quarters and years. Weeks add up to
nothing else. Averages and ratios use stored totals, and `cumulative` and
`prior_period` metrics read stored buckets. A distinct count cannot be added
up. It matches only when the request groups by exactly the stored dimensions.

The identity covers the model, workspace, row constraints, snapshot ID,
source version, data revision, policy version and principal. Set
`shared: true` to let every principal with the same policy version and row
constraints use one rollup. Do this only if the policy version covers all row
access, including any filtering behind `read`.

The SDK does not refresh rollups. Build a new one for each snapshot.

## Choose rollups for a measured workload

This checkout adds `adviseRollups` to the SDK. It takes measurements supplied
by the host and returns a frozen recommendation. It never reads facts, builds
tables or grants access. Measure both routes using the same model, snapshot,
policy, hardware, validation strategy and cache settings.

```js
const advice = adviseRollups(model, {
  workload: [{
    id: 'regional-sales', request, executions: 60,
    raw_us: 12172, rollup_us: { daily: 2725 },
  }],
  candidates: [{
    rollup: 'daily', storage_bytes: 262144, build_us: 36546, maintenance_us: 39444,
  }],
  budget: { max_bytes: 67108864, max_build_us: 5000000 },
});
```

Use one planning horizon for all inputs. For each unique query ID supply a
regular `analyze` request, its execution count and per-read microseconds.
For each candidate supply the initial build, all expected maintenance for
that horizon and a conservative space estimate. Reserve extra space for
temporary files, checkpoints and overlapping versions separately. Inputs
are nonnegative safe integers. Storage per candidate and execution counts
must be positive.

The advisor evaluates all subsets of up to eight declared candidates for
1–256 queries. It minimizes the total of build, maintenance and weighted
read times subject to storage and initial build limits. It uses the same
exact-answer rules as the SDK. A missing measurement or an ineligible
candidate cannot reduce the estimated read cost. Equal read times favor
facts, then the earliest rollup name. Equal totals favor fewer bytes,
less build time, fewer rollups and then sorted names. With Q queries and
C candidates the subset calculation takes O((Q + C) × 2^C) time.

Build selected rollups through a trusted writer. For each request, let the
host include only its suggested receipt in the authorized grant. A null
route reads facts. Recheck permissions and snapshot identity on every
call. The usual fallback rules still apply. If multiple receipts are
granted together the reader chooses the smallest exact match by row count.
Remeasure after changes in data distribution or request mix.

Run `npm run bench:rollup-workload -- --full` to generate a measured example
with a real append, replacement and stale-receipt checks.
See the [workload measurements](../quality/akidb-a-rollup-workload.md).
