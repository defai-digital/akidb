# AkiDB-A starter

Run a small chart against a private, temporary DuckDB database with
Node.js 24 or later and npm. The starter includes the tested AkiDB-A
tarball. The first install downloads the locked DuckDB packages unless
they are already cached. It needs no AX BI checkout or database service.

## Try a chart

From the extracted starter directory, run the following commands.

```sh
npm ci --ignore-scripts --include=optional
npm test
```

The demo checks **USD 90.10 from three paid orders**. Japan contributes
60.00, Taiwan 30.00 and a missing country 0.10. The workspace and payment
policy exclude a sale from a second workspace and a void order. The demo
rejects raw SQL and removes its temporary data on exit.

**Offline use.** npm treats the native DuckDB binary as optional. The
install can succeed even if the binary is missing. Run `npm test` on
the target OS and CPU before going offline. To rehearse reinstallation,
extract a fresh copy on the same machine, run
`npm ci --offline --ignore-scripts --include=optional` and repeat
`npm test`. If a package is missing, restore registry access and repeat
the first two commands. If the binary fails to load, check that it matches
the OS and CPU used by Node.js. The installed demo can run without the npm cache.

To keep a copy of the synthetic inputs, choose a new directory.

```sh
node orders.mjs sample
npx --no-install akidb-a analyze --database sample/sales.duckdb --policy sample/policy.json < sample/analyze.json
npx --no-install akidb-a profile --database sample/sales.duckdb --policy sample/policy.json < sample/profile.json
```

Use a POSIX shell or Windows Command Prompt for `<` input redirection.
In the AkiDB source checkout, run `npm ci --ignore-scripts` and
`node examples/chart-demo.mjs` from `products/akidb-a` instead.

## Adapt the example

- `orders.mjs` defines the schema, two metrics, a snapshot and the policy.
  The application must choose the file, workspace, scope and allowed
  fields. Give agents only the request body.
- Store the original model definition in `policy.json`. Keep the registered
  SDK object in memory. Put `max_rows` and `timeout_ms` in each request
  budget. The policy budget also requires `max_bytes`.
- `chart-query.mjs` translates one grouped query with named metrics.
  It returns `null` for an unsupported shape. Keep the original authorized
  route for these requests. Never retry a refusal with weaker permissions.
- `chart-demo.mjs` calls the local runner. It checks the snapshot and
  keeps exact decimal and integer results as strings.

This example covers a small set of query fields. A host integrating a
chart service must validate the complete request, match each metric and
filter, compare results on the same immutable snapshot and preserve its
response format. See the [SDK guide](https://github.com/defai-digital/akidb/tree/main/products/akidb-a)
and [chart compatibility guide](https://github.com/defai-digital/akidb/blob/main/docs/development/akidb-a-charts.md).

The tarball is a release candidate. Review the
[qualification record](https://github.com/defai-digital/akidb/blob/main/docs/quality/akidb-a-rc.md)
before using it with production data.
