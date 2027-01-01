// Licensed under the Apache License, Version 2.0.

// Internal Q1-derived correctness check. The disposable generator is the
// only instance permitted to install and load the signed core extension.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { cpus, release, tmpdir, totalmem } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { analyze, registerDataset } from '../index.mjs';
import { limits, loadEngine, withDirect, withOwner } from '../test/support/duckdb.mjs';

const { values } = parseArgs({ options: {
  generate: { type: 'boolean' }, sf: { type: 'string', default: '1' }, 'ax-bi': { type: 'boolean' },
} });
if (!values.generate || !['1', '10'].includes(values.sf)) {
  throw new Error('Usage: node bench/tpch.mjs --generate [--sf 1|10] [--ax-bi]');
}
const engine = loadEngine(values['ax-bi']);
const sf = Number(values.sf);
const partitions = sf * 32;
const digest = data => createHash('sha256').update(data).digest('hex');
const elapsed = start => Number((performance.now() - start).toFixed(2));
const literal = value => "'" + value.replaceAll("'", "''") + "'";
const seedLimits = {
  threads: '4', memory_limit: '4GiB', max_temp_directory_size: '16GiB',
  allow_unsigned_extensions: 'false', allow_community_extensions: 'false',
  autoload_known_extensions: 'false', autoinstall_known_extensions: 'false',
};
const report = {
  workload: 'q1-derived-line-items-v1', sf, partitions, started: new Date().toISOString(),
  machine: { platform: process.platform, arch: process.arch, kernel: release(),
    cpu: cpus()[0].model, memory_bytes: totalmem() },
  versions: { node: process.version, ...engine.versions,
    local_host_sha256: digest(await readFile(new URL('../src/local.mjs', import.meta.url))),
    driver_sha256: digest(await readFile(new URL(import.meta.url))) },
  seed_limits: seedLimits, read_limits: limits, verified: false, routes: {},
};
const referenceSQL = `SELECT l_returnflag AS flag, l_linestatus AS status,
  count(*)::VARCHAR AS lines,
  sum(l_quantity)::VARCHAR AS quantity,
  sum(l_extendedprice)::VARCHAR AS price,
  sum(l_extendedprice * (1 - l_discount))::VARCHAR AS discounted,
  sum(l_extendedprice * (1 - l_discount) * (1 + l_tax))::VARCHAR AS charge
FROM lineitem WHERE l_shipdate <= DATE '1998-09-02'
GROUP BY l_returnflag, l_linestatus ORDER BY l_returnflag, l_linestatus`;
const stagingSQL = `CREATE TABLE chart.main.shipments AS
SELECT 'warehouse'::VARCHAR AS workspace_id, l_orderkey::BIGINT AS order_id,
  l_linenumber::INTEGER AS line_number, (hash(l_orderkey) % ${partitions})::INTEGER AS segment,
  l_returnflag AS flag, l_linestatus AS status, l_shipdate AS ship_date,
  l_quantity::DECIMAL(15,2) AS quantity, l_extendedprice::DECIMAL(15,2) AS price,
  (l_extendedprice * (1 - l_discount))::DECIMAL(18,4) AS discounted,
  (l_extendedprice * (1 - l_discount) * (1 + l_tax))::DECIMAL(20,6) AS charge
FROM lineitem ORDER BY segment`;

async function generate(directory, seed, chart) {
  const extensions = join(directory, 'extensions');
  await mkdir(extensions);
  const db = await engine.api.DuckDBInstance.create(seed, {
    ...seedLimits, home_directory: directory, temp_directory: join(directory, 'spill'),
  });
  try {
    const connection = await db.connect();
    async function query(sql) {
      const result = await connection.run(sql);
      try { return await result.getRowObjects(); } finally { result.closeSync(); }
    }
    try {
      await query(`SET extension_directories = [${literal(extensions)}]`);
      const [settings] = await query(`SELECT current_setting('extension_directories')[1] AS first_dir,
        current_setting('allow_unsigned_extensions') AS unsigned, current_setting('allow_community_extensions') AS community`);
      assert.deepEqual(settings, { first_dir: extensions, unsigned: false, community: false });
      await query('INSTALL tpch FROM core');
      await query('LOAD tpch');
      const [extension] = await query(`SELECT installed_from, install_path, extension_version FROM duckdb_extensions()
        WHERE extension_name = 'tpch' AND installed AND loaded`);
      assert.equal(extension.installed_from, 'core');
      const path = await realpath(extension.install_path);
      assert.ok(path.startsWith(extensions + sep));
      report.versions.tpch = extension.extension_version;
      report.versions.tpch_sha256 = digest(await readFile(path));
      const start = performance.now();
      await query(`CALL dbgen(sf = ${sf})`);
      report.generate_ms = elapsed(start);
      const [{ n }] = await query('SELECT count(*) AS n FROM lineitem');
      report.line_items = Number(n);
      assert.equal(report.line_items, sf === 1 ? 6_001_215 : 59_986_052);
      console.error(`SF${sf} generated ${n} line items`);
      const referenceStart = performance.now();
      report.reference = await query(referenceSQL);
      report.reference_ms = elapsed(referenceStart);
      report.reference_sha256 = digest(referenceSQL);
      assert.equal(report.reference.length, 4);
      await query(`ATTACH ${literal(chart)} AS chart`);
      const stageStart = performance.now();
      await query(stagingSQL);
      const [stats] = await query(`SELECT count(*) AS segments, min(n) AS smallest, max(n) AS largest, sum(n) AS total
        FROM (SELECT segment, count(*) AS n FROM chart.main.shipments GROUP BY segment)`);
      assert.equal(stats.segments, BigInt(partitions));
      assert.equal(stats.total, n);
      report.segment_rows = { min: Number(stats.smallest), max: Number(stats.largest) };
      await query('DETACH chart');
      report.stage_ms = elapsed(stageStart);
      report.stage_sha256 = digest(stagingSQL);
    } finally {
      connection.closeSync();
    }
  } finally {
    db.closeSync();
  }
}

const types = {
  workspace_id: 'VARCHAR', order_id: 'BIGINT', line_number: 'INTEGER', segment: 'INTEGER',
  flag: 'VARCHAR', status: 'VARCHAR', ship_date: 'DATE', quantity: 'DECIMAL(15,2)',
  price: 'DECIMAL(15,2)', discounted: 'DECIMAL(18,4)', charge: 'DECIMAL(20,6)',
};
const scales = { lines: 0, quantity: 2, price: 2, discounted: 4, charge: 6 };
const model = registerDataset({
  dataset: 'shipments', version: 1, grain: ['workspace_id', 'order_id', 'line_number'],
  columns: Object.fromEntries(Object.entries(types).map(([k, type]) => [k, { type, nullable: false }])),
  dimensions: Object.fromEntries(['flag', 'status', 'ship_date'].map(column => [column, { column, version: 1 }])),
  metrics: Object.fromEntries(Object.keys(scales).map(column => [column, column === 'lines'
    ? { version: 1, aggregation: 'count', unit: 'lines' }
    : { version: 1, aggregation: 'sum', column, unit: column === 'quantity' ? 'units' : 'currency' }])),
});
const request = {
  dataset: model.dataset, version: model.version, mode: 'exact', group_by: ['flag', 'status'],
  metrics: Object.keys(scales), filters: [{ dimension: 'ship_date', op: 'lte', value: '1998-09-02' }],
  budget: { max_rows: 10, timeout_ms: 30_000 },
};

// The stage assigns each order to exactly one segment. Only additive
// metrics cross segment boundaries. Preserve each decimal's full scale.
function add(groups, row) {
  const key = JSON.stringify([row.flag, row.status]);
  const total = groups.get(key) ?? { flag: row.flag, status: row.status };
  for (const [name, scale] of Object.entries(scales)) {
    const value = row[name];
    assert.match(value, /^\d+(\.\d+)?$/);
    assert.equal(value.split('.')[1]?.length ?? 0, scale);
    const sum = BigInt(value.replace('.', '')) + BigInt(total[name]?.replace('.', '') ?? 0);
    const digits = String(sum).padStart(scale + 1, '0');
    total[name] = scale ? digits.slice(0, -scale) + '.' + digits.slice(-scale) : digits;
  }
  groups.set(key, total);
}

async function checkRoute(read) {
  const [actual] = await read('SELECT ' + Object.keys(limits).map(key =>
    `current_setting('${key}')::VARCHAR AS ${key}`).join(', '), []);
  assert.deepEqual({ ...actual }, { ...limits, memory_limit: '128.0 MiB', max_temp_directory_size: '0 bytes' });
  // Extension inventory needs filesystem access. The read-only chart
  // instance can inspect its registered functions without opening files.
  const [state] = await read(`SELECT count(*) > 0 AS generator_present FROM duckdb_functions()
    WHERE function_name IN ('dbgen', 'tpch_queries')`, []);
  assert.equal(state.generator_present, false);
  const groups = new Map();
  const snapshot = { id: `shipments-sf${sf}`, observed_at: report.started, complete: true };
  const start = performance.now();
  for (let index = 0; index < partitions; index++) {
    const response = await analyze(model, request, {
      authorize: () => ({
        dataset: model, workspace_id: 'warehouse', snapshot, read, metrics: request.metrics,
        dimensions: Object.keys(model.dimensions), profiles: [], budget: { ...request.budget, max_bytes: 65536 },
        constraints: [{ column: 'segment', op: 'eq', value: String(index) }],
      }),
    });
    assert.equal(response.cache, 'disabled');
    for (const row of response.rows) add(groups, row);
  }
  const sdk_ms = elapsed(start);
  const rows = Array.from(groups.values()).sort((a, b) => (a.flag + a.status).localeCompare(b.flag + b.status));
  assert.deepEqual(rows, report.reference);
  return { sdk_ms, queries: partitions, rows, observed_limits: actual,
    generator_present: state.generator_present, verified: true };
}

const directory = await realpath(await mkdtemp(join(tmpdir(), 'akidb-a-tpch-')));
try {
  const seed = join(directory, 'seed.duckdb');
  const chart = join(directory, 'chart.duckdb');
  await generate(directory, seed, chart);
  report.seed_bytes = (await stat(seed)).size;
  report.chart_bytes = (await stat(chart)).size;
  report.routes.direct = await withDirect(engine, chart, checkRoute);
  if (values['ax-bi']) {
    const owner = resolve(process.env.AX_BI_ROOT, 'ax-bi-services/dist/native/localDuckDbOwner.js');
    report.versions.owner_sha256 = digest(await readFile(owner));
    report.routes.owner = await withOwner(engine, chart, checkRoute);
  }
  report.verified = true;
} finally {
  await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  report.finished = new Date().toISOString();
  report.process_peak_rss_kib = process.resourceUsage().maxRSS;
  console.log(JSON.stringify(report));
}
