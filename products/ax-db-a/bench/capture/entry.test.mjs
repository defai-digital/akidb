// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isEntry } from '../entry.mjs';

const root = mkdtempSync(join(tmpdir(), 'entry test '));
const link = join(root, 'bench link');
after(() => rmSync(root, { recursive: true, force: true }));
symlinkSync(fileURLToPath(new URL('../', import.meta.url)), link, process.platform === 'win32' ? 'junction' : 'dir');

const cliCases = [
  ['verified.mjs', ['--help'], 0, 'stdout', /Usage:/],
  ['verified-coverage.mjs', ['--help'], 0, 'stdout', /Usage:/],
  ['verified-handoff.mjs', ['--help'], 0, 'stderr', /Usage:/],
  ['seasonal-robustness.mjs', ['--help'], 0, 'stdout', /Usage:/],
  ['verified-controls.mjs', ['--bogus-option'], 1, 'stderr', /unknown option/i],
  ['capture/run.mjs', [], 2, 'stderr', /Usage:/],
  ['capture/audit.mjs', [], 2, 'stderr', /Usage:/],
];

test('the older Node fallback resolves linked scripts and ignores stdin', () => {
  const url = new URL('../verified.mjs', import.meta.url).href;
  const script = join(link, 'verified.mjs');
  assert.equal(isEntry({ url }, script), true);
  assert.equal(isEntry({ url: pathToFileURL(script).href }, fileURLToPath(url)), true);
  assert.equal(isEntry({ url, main: false }, script), false);
  assert.equal(isEntry({ url }, join(link, 'verified-controls.mjs')), false);
  assert.equal(isEntry({ url }, '-'), false);
});

function node(args, status) {
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr || 'unexpected exit status');
  return result;
}

for (const [file, args, status, stream, pattern] of cliCases) {
  test(file + ' reaches its CLI through a linked directory', () => {
    const result = node([join(link, file), ...args], status);
    assert.match(result[stream], pattern);
  });
}

test('importing the same modules leaves every CLI inactive', () => {
  const modules = cliCases.map(([file]) => pathToFileURL(join(link, file)).href);
  const script = 'for (const url of ' + JSON.stringify(modules) + ') await import(url)';
  const result = node(['--input-type=module', '--eval', script], 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});
