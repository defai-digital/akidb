// Licensed under the Apache License, Version 2.0.

// Use the npm CLI which invoked the script, including on Windows. No registry
// or sibling checkout is needed after npm ci has populated the tarball cache.
import '../src/node-version.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadEngine, withFixture } from '../test/support/duckdb.mjs';
import { chart, definition, policy, seed } from '../test/support/catalog.mjs';
import { withGrpcServer } from '../test/support/grpc.mjs';
import metadata from '../package.json' with { type: 'json' };
import { releaseDurations } from './release-durations.mjs';
import { qualificationManifest } from './qualification-manifest.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const { values } = parseArgs({ options: { output: { type: 'string' }, release: { type: 'boolean' } } });
const { npm_execpath: cli, ...env } = process.env;
assert.ok(cli, 'Run npm run test:pack');
delete env.NODE_PATH;
const npm = (cwd, ...args) => execFileSync(process.execPath, [cli, ...args, '--offline',
  '--ignore-scripts', '--no-fund', '--no-audit'], { cwd, encoding: 'utf8', env });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const scratch = await mkdtemp(join(tmpdir(), 'akidb-a package '));
const consumer = join(scratch, 'isolated');
const installed = join(consumer, 'node_modules', metadata.name);
const bin = join(installed, metadata.bin['ax-db-a']);
const save = (path, value) => writeFile(path, JSON.stringify(value) + '\n', { flag: 'wx' });

// Exercise the exact files a developer receives. The package lock starts
// from the checkout so npm can resolve every platform binding offline.
async function verifyStarter(archive, packed) {
  const starter = join(scratch, 'starter');
  await mkdir(starter);
  const examples = ['orders.mjs', 'chart-query.mjs', 'chart-demo.mjs'];
  for (const name of [...examples, 'README.md']) {
    await copyFile(join(root, 'examples', name), join(starter, name));
  }
  for (const name of ['package-lock.json', 'LICENSE']) {
    await copyFile(join(root, name), join(starter, name));
  }
  await copyFile(archive, join(starter, packed.filename));
  await save(join(starter, 'package.json'), {
    name: 'ax-db-a-starter', private: true, version: metadata.version, type: 'module',
    engines: metadata.engines, scripts: { test: 'node chart-demo.mjs' },
    dependencies: { 'ax-db-a': 'file:' + packed.filename, ...metadata.peerDependencies },
  });
  npm(starter, 'install', '--package-lock-only');
  const { packages } = JSON.parse(await readFile(join(starter, 'package-lock.json')));
  assert.equal(packages['node_modules/ax-db-a'].integrity, packed.integrity);
  // The same release ZIP must install on all three targets, even when
  // npm generated its lock on a single host.
  const source = JSON.parse(await readFile(join(root, 'package-lock.json')));
  for (const platform of ['darwin-arm64', 'linux-x64', 'win32-x64']) {
    const key = 'node_modules/@duckdb/node-bindings-' + platform;
    assert.equal(packages[key]?.version, metadata.peerDependencies['@duckdb/node-api'], key);
    assert.equal(packages[key].integrity, source.packages[key].integrity, key);
  }
  // npm can report success even when it skipped the native binding.
  // Exercise both installs before the parent supplies its own DuckDB.
  const options = { cwd: starter, env, encoding: 'utf8', timeout: 30_000 };
  npm(starter, 'ci', '--omit=optional', '--include=prod');
  const missing = spawnSync(process.execPath, ['chart-demo.mjs'], options);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /DuckDB.*--include=optional/);
  npm(starter, 'ci', '--include=optional');
  const result = JSON.parse(execFileSync(process.execPath, ['chart-demo.mjs'], options));
  assert.deepEqual(result.total, { sales: '90.10', paid_orders: '3' });
  assert.equal(result.raw_query, 'rejected');
  const files = [...examples, 'README.md', 'LICENSE', 'package-lock.json', 'package.json', packed.filename];
  return async output => {
    const target = join(output, 'starter');
    await mkdir(target);
    for (const name of files) await copyFile(join(starter, name), join(target, name), constants.COPYFILE_EXCL);
  };
}

// Compare installed bytes, independent of compression, archive modes and
// timestamps. Bind the same SDK files and source lock as the soak driver.
async function compareContents(paths) {
  const files = [];
  for (const path of paths) {
    const expected = hash(await readFile(join(root, path)));
    assert.equal(hash(await readFile(join(installed, path))), expected, path);
    files.push([path, expected]);
  }
  const sdk = files.filter(([path]) => path !== 'README.md' && path !== 'LICENSE');
  sdk.push(['package-lock.json', hash(await readFile(join(root, 'package-lock.json')))]);
  sdk.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return { content_sha256: hash(JSON.stringify(files)), sdk_sha256: hash(JSON.stringify(sdk)) };
}

try {
  await mkdir(consumer);
  const [packed] = JSON.parse(npm(root, 'pack', '--json', '--pack-destination', consumer));
  const artifact = join(consumer, packed.filename);
  const digest = hash(await readFile(artifact));
  assert.equal(packed.version, metadata.version);
  const paths = packed.files.map(file => file.path).sort();
  assert.deepEqual(paths, [
    'index.mjs', 'index.d.mts', 'catalog.d.mts', 'evidence.d.mts', 'import.d.mts', 'refresh.d.mts', 'metric-refresh.d.mts',
    'task-feed.d.mts', 'forecast.d.mts',
    'runtime.d.mts', 'statistics.d.mts', 'analysis-session.d.mts', 'bin/ax-db-a.mjs', 'package.json', 'README.md', 'LICENSE',
    'src/analysis-contracts.d.mts', 'src/proto/analytics.proto',
    ...['analysis', 'analysis-calendar', 'analysis-contracts', 'analysis-fingerprint', 'analysis-manifest',
      'analysis-replay', 'analysis-session', 'anomaly-method',
      'catalog', 'catalog-query', 'contract',
      'comparison-contract', 'contribution-ranking', 'data-quality', 'diagnosis',
      'diagnosis-execution', 'discover-anomaly', 'evidence', 'execution', 'forecast', 'grpc', 'import', 'local',
      'local-analytics',
      'mcp', 'mcp-sessions', 'metric-refresh', 'metrics', 'node-version', 'observations', 'population-gate', 'ratio-change', 'refresh',
      'refresh-store', 'rollup', 'rollup-advisor', 'run-query', 'runs',
      'runtime', 'series', 'session-comparison', 'source-ax-db-s', 'statistics', 'student', 'task-feed', 'trend']
      .map(key => 'src/' + key + '.mjs'),
  ].sort());
  const [second] = JSON.parse(npm(root, 'pack', '--json', '--pack-destination', scratch));
  assert.equal(second.integrity, packed.integrity);
  assert.equal(hash(await readFile(join(scratch, second.filename))), digest);

  // Stage 1. The installed SDK and all public types work without native dependencies.
  await save(join(consumer, 'package.json'), { name: 'client', private: true, type: 'module' });
  npm(consumer, 'install', './' + packed.filename, '--save-exact');
  const fingerprints = await compareContents(paths);
  for (const command of ['ax-db-a', 'akidb-a']) {
    const shim = process.platform === 'win32'
      ? [process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', `node_modules\\.bin\\${command}.cmd --version`]]
      : [`./node_modules/.bin/${command}`, ['--version']];
    assert.equal(execFileSync(...shim, { cwd: consumer, env, encoding: 'utf8' }).trim(), metadata.version);
  }
  const node = (...args) => execFileSync(process.execPath, args, { cwd: consumer, env, encoding: 'utf8' });
  const resolvePeer = () => node('--input-type=commonjs', '--eval', `
    const cli = require('node:module').createRequire(process.argv[1]);
    try { console.log(cli.resolve('@duckdb/node-api/package.json')); }
    catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
  `, bin).trim();
  assert.equal(resolvePeer(), '', 'The standalone client must start without an ambient DuckDB peer');
  assert.equal(node(bin, '--version').trim(), metadata.version);
  const exports = JSON.parse(node('--input-type=module', '--eval',
    "import * as sdk from 'ax-db-a'; console.log(JSON.stringify(Object.keys(sdk).sort()))"));
  assert.deepEqual(exports, ['AnalysisError', 'adviseRollups', 'agentRuns', 'analyze', 'analyzeRuns', 'analyzeRunsWithEvidence',
    'buildRollup', 'compareGroups',
    'comparePeriods', 'compileCountRollup', 'correlate', 'createAnalyticsRuntime', 'detectAnomalies',
    'explainChange', 'importSemanticModel', 'openRunMaterialization', 'profileDataset', 'profileRuns', 'registerDataset',
    'getAnalysisEvidence', 'replayAnalysis', 'startAnalysis', 'verifyRunEvidence', 'backtestForecast',
    'exportAnalysisReceipt', 'importAnalysisReceipt', 'openMetricMaterialization', 'openTaskFeed',
    'stageAkidbSSnapshot'].sort());
  node('--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import { detectAnomalies } from 'ax-db-a';
    const result = detectAnomalies({ method: 'seasonal_pooled_t', point_alpha: 0.05,
      baseline: [1, 2, 3, 4, 5], values: [7, 8] });
    assert.equal(result.degrees_of_freedom, 4);
    assert.deepEqual(result.anomalies.map(point => point.index), [1]);
  `);
  const declarations = (await readdir(join(root, 'test'))).filter(file => file.endsWith('.mts'));
  for (const file of declarations) await copyFile(join(root, 'test', file), join(consumer, file));
  node(join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit', '--strict',
    '--target', 'es2022', '--module', 'nodenext', ...declarations);
  const writeStarter = await verifyStarter(artifact, packed);
  await save(join(consumer, 'policy.json'), { ...policy, model: definition });
  await withFixture(loadEngine(), seed, async file => {
    const args = [bin, 'analyze', '--database', file, '--policy', 'policy.json'];
    const invoke = () => spawnSync(process.execPath, args, { cwd: consumer, env, encoding: 'utf8',
      input: JSON.stringify(chart), timeout: 20_000 });
    const unavailable = invoke();
    assert.equal(unavailable.status, 1);
    assert.deepEqual(JSON.parse(unavailable.stderr), { error: 'ENGINE_UNAVAILABLE' });

    // Stage 2. A parent host provides the pinned peer from the verified lockfile.
    await copyFile(join(root, 'package-lock.json'), join(scratch, 'package-lock.json'));
    await save(join(scratch, 'package.json'), {
      name: 'qualification-host', private: true, devDependencies: metadata.devDependencies,
    });
    npm(scratch, 'ci', '--include=dev', '--include=optional');
    // Windows may preserve an 8.3 TEMP prefix in the module resolver.
    // Compare both canonical paths so a different peer still fails.
    const expectedPeer = join(scratch, 'node_modules/@duckdb/node-api/package.json');
    assert.equal(await realpath(resolvePeer()), await realpath(expectedPeer));
    for (const name of ['diagnose-change', 'discover-anomaly', 'profile-quality', 'compare-groups']) {
      const file = name + '.mjs';
      await copyFile(join(root, 'examples', file), join(consumer, file));
      const session = JSON.parse(node(file));
      assert.equal(session.status, name === 'discover-anomaly' ? 'partial' : 'completed');
      assert.ok(session.result.evidence.length > 0);
      assert.ok(session.result.claim_graph.length > 0);
      assert.match(session.result.manifest.result_fingerprint, /^[0-9a-f]{64}$/);
    }
    const cli = invoke();
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).rows[0].sales, '3.00');
    const call = { name: 'query_metrics', arguments: { metrics: ['sales'],
      period: { start: '2026-11-01', end_exclusive: '2026-12-01' } } };
    const mcp = spawnSync(process.execPath, [bin, 'mcp', ...args.slice(2)], { cwd: consumer, env, encoding: 'utf8',
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: call }) + '\n', timeout: 20_000 });
    assert.equal(mcp.status, 0, mcp.stderr);
    assert.equal(JSON.parse(mcp.stdout).result.structuredContent.rows[0].sales, '3.00');
    await withGrpcServer(file, join(consumer, 'policy.json'), async request => {
      const result = await request('queryMetrics', call.arguments);
      assert.equal(result.rows[0].sales, '3.00');
    }, { bin, cwd: consumer, env });
  });

  const bom = JSON.parse(npm(root, 'sbom', '--package-lock-only', '--sbom-format=cyclonedx'));
  // Optional gRPC tooling adds these exact BSD-3-Clause and ISC components.
  // Keep the gate for every other change to the SBOM.
  const grpcLicenses = {
    'BSD-3-Clause': new Set(['protobufjs', '@protobufjs/aspromise', '@protobufjs/base64',
      '@protobufjs/codegen', '@protobufjs/eventemitter', '@protobufjs/fetch', '@protobufjs/float',
      '@protobufjs/path', '@protobufjs/pool', '@protobufjs/utf8']),
    ISC: new Set(['cliui', 'get-caller-file', 'y18n', 'yargs-parser']),
  };
  for (const component of bom.components) {
    assert.ok(component.licenses?.length);
    for (const entry of component.licenses) {
      const license = entry.license?.id;
      assert.ok(['MIT', 'Apache-2.0'].includes(license) || grpcLicenses[license]?.has(component.name),
        `Review dependency license for ${component.name} ${component.version}: ${license}`);
    }
  }
  const report = { name: packed.name, version: packed.version, node: process.version, os: process.platform,
    arch: process.arch, sha256: digest, ...fingerprints, integrity: packed.integrity, filename: packed.filename,
    size: packed.size, files: packed.files.length, exports, components: bom.components.length,
    reproducible: true, peer_free_sdk: true, installed_cli: true, installed_mcp: true, installed_grpc: true, starter_verified: true, verified: true };
  if (values.release && !packed.version.includes('-')) {
    assert.match(packed.version, /^\d+\.\d+\.\d+$/);
    if (packed.version === '3.0.0') {
      // Keep the original duration digests separate from the repackaged SDK.
      assert.equal(report.sdk_sha256, qualificationManifest().sdk_sha256);
      const basis = JSON.parse(execFileSync('python3', ['-B', resolve(root, '../../scripts/verify_release.py')]));
      assert.equal(basis.release_versions['akidb-a'], packed.version);
      assert.equal(basis.duration_seconds, 14400);
      report.native_duration_basis = {
        version: basis.versions['akidb-a'], reviewed_commit: basis.reviewed_commit,
        reason: 'version-only alignment',
      };
      report.native_duration_sha256 = Object.fromEntries(Object.entries(basis.report_sha256)
        .filter(([key]) => key.startsWith('akidb-a/')).map(([key, digest]) => [key.split('/')[1], digest]));
    } else {
      const directory = resolve(root, '../../docs/quality/evidence/akidb-a', packed.version);
      report.native_duration_sha256 = releaseDurations(report.sdk_sha256, directory);
    }
  }
  if (values.output !== undefined) {
    assert.ok(values.output.trim(), 'Choose an empty output directory');
    const output = resolve(values.output);
    await mkdir(output, { recursive: true });
    assert.equal((await readdir(output)).length, 0, 'Choose an empty output directory');
    await copyFile(artifact, join(output, packed.filename), constants.COPYFILE_EXCL);
    await writeStarter(output);
    await save(join(output, 'package-receipt.json'), report);
    await save(join(output, 'development.cdx.json'), bom);
    await writeFile(join(output, 'SHA256SUMS'), digest + '  ' + packed.filename + '\n', { flag: 'wx' });
  }
  console.log(JSON.stringify(report));
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
}
