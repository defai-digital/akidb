// Licensed under the Apache License, Version 2.0.

// Use the npm CLI which invoked the script, including on Windows. No registry
// or sibling checkout is needed after npm ci has populated the tarball cache.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadEngine, withFixture } from '../test/support/duckdb.mjs';
import { chart, definition, policy, seed } from '../test/support/catalog.mjs';
import metadata from '../package.json' with { type: 'json' };

const root = fileURLToPath(new URL('..', import.meta.url));
const { values } = parseArgs({ options: { output: { type: 'string' } } });
const { npm_execpath: cli, ...env } = process.env;
assert.ok(cli, 'Run npm run test:pack');
delete env.NODE_PATH;
delete env.AX_BI_ROOT;
const npm = (cwd, ...args) => execFileSync(process.execPath, [cli, ...args, '--offline',
  '--ignore-scripts', '--no-fund', '--no-audit'], { cwd, encoding: 'utf8', env });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const scratch = await mkdtemp(join(tmpdir(), 'akidb-a package '));
const consumer = join(scratch, 'isolated');
const bin = join(consumer, 'node_modules', metadata.name, metadata.bin['akidb-a']);
const save = (path, value) => writeFile(path, JSON.stringify(value) + '\n');

try {
  await mkdir(consumer);
  const [packed] = JSON.parse(npm(root, 'pack', '--json', '--pack-destination', consumer));
  const artifact = join(consumer, packed.filename);
  const digest = hash(await readFile(artifact));
  assert.equal(packed.version, metadata.version);
  assert.deepEqual(packed.files.map(file => file.path).sort(), [
    'index.mjs', 'index.d.mts', 'catalog.d.mts', 'evidence.d.mts', 'refresh.d.mts', 'runtime.d.mts',
    'statistics.d.mts', 'bin/akidb-a.mjs', 'package.json', 'README.md', 'LICENSE',
    ...['analysis', 'catalog', 'catalog-query', 'contract', 'evidence', 'execution', 'local',
      'refresh', 'refresh-store', 'run-query', 'runs', 'runtime', 'series', 'statistics']
      .map(key => 'src/' + key + '.mjs'),
  ].sort());
  const [second] = JSON.parse(npm(root, 'pack', '--json', '--pack-destination', scratch));
  assert.equal(second.integrity, packed.integrity);
  assert.equal(hash(await readFile(join(scratch, second.filename))), digest);

  // Stage 1. The installed SDK and all public types work without native dependencies.
  await save(join(consumer, 'package.json'), { name: 'client', private: true, type: 'module' });
  npm(consumer, 'install', './' + packed.filename, '--save-exact');
  const shim = process.platform === 'win32'
    ? [process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', 'node_modules\\.bin\\akidb-a.cmd --version']]
    : ['./node_modules/.bin/akidb-a', ['--version']];
  assert.equal(execFileSync(...shim, { cwd: consumer, env, encoding: 'utf8' }).trim(), metadata.version);
  const node = (...args) => execFileSync(process.execPath, args, { cwd: consumer, env, encoding: 'utf8' });
  assert.equal(node(bin, '--version').trim(), metadata.version);
  const exports = JSON.parse(node('--input-type=module', '--eval',
    "import * as sdk from 'akidb-a'; console.log(JSON.stringify(Object.keys(sdk).sort()))"));
  assert.deepEqual(exports, ['AnalysisError', 'agentRuns', 'analyze', 'analyzeRuns', 'compareGroups',
    'comparePeriods', 'compileCountRollup', 'correlate', 'createAnalyticsRuntime', 'detectAnomalies',
    'explainChange', 'openRunMaterialization', 'profileDataset', 'profileRuns', 'registerDataset',
    'verifyRunEvidence'].sort());
  const declarations = (await readdir(join(root, 'test'))).filter(file => file.endsWith('.mts'));
  for (const file of declarations) await copyFile(join(root, 'test', file), join(consumer, file));
  node(join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit', '--strict',
    '--target', 'es2022', '--module', 'nodenext', ...declarations);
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
    npm(scratch, 'ci', '--include=dev');
    const cli = invoke();
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).rows[0].sales, '3.00');
  });

  const bom = JSON.parse(npm(root, 'sbom', '--package-lock-only', '--sbom-format=cyclonedx'));
  for (const component of bom.components) {
    assert.ok(component.licenses?.length);
    for (const entry of component.licenses) {
      assert.ok(['MIT', 'Apache-2.0'].includes(entry.license?.id), 'Review dependency licenses');
    }
  }
  const report = { name: packed.name, version: packed.version, node: process.version, os: process.platform,
    arch: process.arch, sha256: digest, integrity: packed.integrity, filename: packed.filename,
    size: packed.size, files: packed.files.length, exports, components: bom.components.length,
    reproducible: true, peer_free_sdk: true, installed_cli: true, verified: true };
  if (values.output) {
    const output = resolve(values.output);
    await mkdir(output, { recursive: true });
    await copyFile(artifact, join(output, packed.filename), constants.COPYFILE_EXCL);
    await save(join(output, 'package-receipt.json'), report);
    await save(join(output, 'development.cdx.json'), bom);
    await writeFile(join(output, 'SHA256SUMS'), digest + '  ' + packed.filename + '\n');
  }
  console.log(JSON.stringify(report));
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
}
