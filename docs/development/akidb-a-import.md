# Import metric definitions into AkiDB-A

**1.1 development** · `akidb-a import` turns an existing semantic model into
a draft AkiDB-A dataset and a report. You review the draft and register it.
The command reads two JSON files. It opens no database, uses no network and
never copies SQL.

| Source | Accepted versions |
| --- | --- |
| dbt `target/semantic_manifest.json` | Interface version 0.9 (written by dbt 1.10 and 1.11) and 0.214 (dbt 1.12) |
| [Apache Ossie](https://github.com/open-semantic-interchange/OSI), formerly OSI | 0.1.0 and 0.1.1 |

**Using dbt? Import the manifest, not the OSI file.** dbt 1.12 also writes
`target/osi_document.json`, which loses meaning. In our test project it turned
a month-to-date total into a plain sum, and a change from last year into
`SUM(amount) - SUM(amount)`, which is always zero. The OSI file does not mark
these metrics, so no importer can detect the first kind.

## Run it

```sh
npx akidb-a import --input target/semantic_manifest.json --context context.json > draft.json
```

The source formats do not state the workspace column, exact types, row grain
or units. Supply them in the context. Start with `{"datasets":{},"metrics":{}}`
and the report names what is missing by location. Repeat as you fill it in,
until it has entries such as these.

```json
{
  "datasets": {
    "orders": {
      "dataset": "orders", "version": 1, "grain": ["workspace_id", "order_id"], "time_field": "ordered_at",
      "columns": {
        "workspace_id": { "type": "VARCHAR", "nullable": false },
        "order_id": { "type": "BIGINT", "nullable": false },
        "ordered_at": { "type": "TIMESTAMP", "nullable": true },
        "amount": { "type": "DECIMAL(24,2)", "nullable": true }
      }
    }
  },
  "metrics": { "revenue": { "unit": "USD" } }
}
```

Use the dbt semantic model name or the Ossie dataset name as the key.
`dataset` is the DuckDB table. The command exits with `INCOMPLETE_IMPORT`
when anything was left out. Read the report, then add `--allow-partial` to
accept the draft without those parts. `importSemanticModel(document, context)`
does the same in JavaScript.

## Read the report

Each metric, dimension and relationship has one entry with its location.

| Status | What to do |
| --- | --- |
| `converted` | Review it, and any `notes`. |
| `needs_input` | Add the item named in `context`. |
| `unsupported` | Define it by hand or leave it out. `reason` says why. |
| `ignored` | An unused measure or a saved query. Nothing to do. |

Three notes mark a known difference. `PERIOD_END`: by default dbt shows a
month-to-date metric in a monthly chart as the value on the first day.
AkiDB-A shows the whole month. Daily charts agree. `LEAP_DAY`: a one-year
offset from 29 February gives NULL here, while dbt uses 28 February.
`DAY_BUCKETS`: dbt groups this time dimension by the hour or finer, and
AkiDB-A starts at days.

| dbt | AkiDB-A |
| --- | --- |
| Simple metrics with `sum`, `count`, `count_distinct`, `average`, `min`, `max` over a column | The same aggregation |
| Ratio | `ratio`, or `derived` when a part is not a count or sum |
| Derived with `+ - * /` over metrics | `derived` |
| `offset_window` in years | `prior_period`, named `<metric>_prior_<n>_year` |
| Cumulative with `grain_to_date` month, quarter or year | `cumulative` |
| One comparison on a dimension of the same model | The metric's filter |
| Time dimension | One dimension per bucket, such as `ordered_at__month` |
| Foreign entity | A relationship, with dimensions such as `customer__region` |

These are reported as unsupported: medians and percentiles, conversion
metrics, trailing windows in days, numbers inside an expression, several
conditions in a filter, filters through a join, calculated columns,
`fill_nulls_with`, `join_to_timespine` and non-additive dimensions. From
Ossie, the importer accepts `SUM`, `MIN`, `MAX`, `AVG` and `COUNT` of one
column and a quotient of two sums.

## How it was checked

The [test project](../../products/akidb-a/test/support/dbt) was built with dbt
1.12.8. MetricFlow 0.214.0 answered seven queries over 400 synthetic orders,
and plain SQL agreed. The imported metrics give the same 1,302 values. Of its
22 metrics, 15 convert and 7 are reported.

In a ratio that uses one metric twice, give the input an `alias`. Without it,
MetricFlow 0.214.0 divided the metric by itself and returned 1.
