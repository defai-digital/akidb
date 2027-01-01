// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../../', import.meta.url);
const packages = ['products/ax-db-a', 'products/ax-db-s/node', 'sdks/typescript'];

test('standalone packages and their locks require Node.js 26 or later', () => {
  const read = path => JSON.parse(readFileSync(new URL(path, root), 'utf8'));
  for (const dir of packages) {
    const { engines } = read(dir + '/package.json');
    assert.equal(engines.node, '>=26.0.0', dir);
    if (dir !== 'products/ax-db-s/node') {
      assert.deepEqual(read(dir + '/package-lock.json').packages[''].engines, engines, dir);
    }
  }
});

// Keep CI on the supported runtime. Use a fresh process for every module
// so neither the simulated version nor the loader cache leaks into other tests.
function load(entry, version) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', `
    Object.defineProperty(process.versions, 'node', { value: process.argv[1] });
    await import(process.argv[2]);
  `, version, new URL(entry, root).href], { encoding: 'utf8', timeout: 10000 });
}

for (const entry of [
  'products/ax-db-a/index.mjs', 'products/ax-db-a/bin/ax-db-a.mjs',
  'products/ax-db-a/scripts/qualify-soak.mjs', 'products/ax-db-a/scripts/run-soak.mjs',
  'products/ax-db-s/node/index.js', 'products/ax-db-s/node/scripts/build.mjs',
  'sdks/typescript/dist/index.js',
]) {
  test(entry + ' rejects unsupported runtimes before doing work', () => {
    for (const version of ['22.13.0', '24.24.0', '25.9.0']) {
      const result = load(entry, version);
      assert.ifError(result.error);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /AX DB requires Node\.js 26 or later/);
    }
  });
}

for (const entry of [
  'products/ax-db-a/index.mjs', 'products/ax-db-s/node/node-version.js', 'sdks/typescript/dist/index.js',
]) {
  test(entry + ' accepts the baseline and later majors', () => {
    for (const version of ['26.0.0', '27.0.0']) {
      const result = load(entry, version);
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
    }
  });
}

for (const entry of [
  'products/ax-db-a/src/node-version.mjs', 'products/ax-db-s/node/node-version.js', 'sdks/typescript/dist/node-version.js',
]) {
  test(entry + ' requires macOS 27 or later on Darwin', () => {
    for (const version of ['26.9.1', '27.0', '28.1']) {
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import childProcess from 'node:child_process';
        import { syncBuiltinESMExports } from 'node:module';
        Object.defineProperty(process, 'platform', { value: 'darwin' });
        childProcess.execFileSync = () => process.argv[1];
        syncBuiltinESMExports();
        await import(process.argv[2]);
      `, version, new URL(entry, root).href], { encoding: 'utf8', timeout: 10000 });
      assert.ifError(result.error);
      if (version.startsWith('26.')) {
        assert.equal(result.status, 1);
        assert.match(result.stderr, /AX DB requires macOS 27 or later/);
      } else {
        assert.equal(result.status, 0, result.stderr);
      }
    }
  });
}
