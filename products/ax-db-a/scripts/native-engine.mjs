// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import lock from '../package-lock.json' with { type: 'json' };
import pins from './native-pins.json' with { type: 'json' };

const prefix = '@duckdb/node-bindings-';
const source = 'd54cbbe3df';
const libraries = { darwin: 'libduckdb.dylib', linux: 'libduckdb.so', win32: 'duckdb.dll' };
const platform = process.platform + '-' + process.arch;
export const durationTargets = Object.freeze(['darwin-arm64', 'linux-x64', 'win32-x64']);

// This check also runs offline, possibly on a different host from the report.
export function isPinnedEngine(native, host = platform) {
  assert.deepEqual(Object.keys(native).sort(), ['addon_sha256', 'library_sha256', 'source_id', 'target']);
  const { target, source_id, addon_sha256, library_sha256 } = native;
  assert.ok(typeof target === 'string' && Object.hasOwn(pins, target));
  assert.equal(target.replace(/-musl$/, ''), host);
  assert.match(source_id, /^[a-f0-9]{8,40}$/);
  assert.match(addon_sha256, /^[a-f0-9]{64}$/);
  assert.match(library_sha256, /^[a-f0-9]{64}$/);
  const pin = pins[target];
  assert.equal(pin.integrity, lock.packages['node_modules/' + prefix + target].integrity);
  return source_id === source && addon_sha256 === pin.addon_sha256 && library_sha256 === pin.library_sha256;
}

// Reject unsupported candidates before spending a day measuring them.
export function requireDurationTarget(machine, native) {
  const host = machine.platform + '-' + machine.arch;
  assert.ok(durationTargets.includes(host) && native.target === host && isPinnedEngine(native, host));
  if (host === 'darwin-arm64') assert.ok(Number(/^macOS (\d+)\b/.exec(machine.os)?.[1]) >= 26);
  if (host === 'linux-x64') assert.match(machine.os, /^Ubuntu 24\.04\b/);
  if (host === 'win32-x64') assert.match(machine.os, /^Windows\b/i);
}

function hashFile(path) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = openSync(path, 'r');
  try {
    let size;
    while ((size = readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, size));
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

// Bind evidence to both mapped files. Resolving the package alone can miss
// a loader override or two simultaneous native engines. Never emit paths.
export function loadedNative(source_id) {
  const canonical = path => {
    const real = realpathSync.native(path);
    return process.platform === 'win32' ? real.toLowerCase() : real;
  };
  const objects = process.report.getReport().sharedObjects;
  function unique(paths, name) {
    const matches = paths.filter(path => basename(path).toLowerCase() === name);
    assert.equal(matches.length, 1);
    return canonical(matches[0]);
  }
  const addon = unique(objects, 'duckdb.node');
  assert.equal(addon, unique(Object.keys(createRequire(import.meta.url).cache), 'duckdb.node'));
  const directory = dirname(addon);
  const metadata = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  const target = metadata.name.slice(prefix.length);
  assert.equal(metadata.name, prefix + target);
  assert.equal(metadata.version, lock.packages['node_modules/' + metadata.name].version);
  const name = libraries[process.platform];
  const library = unique(objects, name);
  assert.equal(library, canonical(join(directory, name)));
  return { target, source_id, addon_sha256: hashFile(addon), library_sha256: hashFile(library) };
}

export async function nativeSource(read, version) {
  const [row] = await read('SELECT library_version, source_id FROM pragma_version()', []);
  assert.equal(row.library_version, version);
  return row.source_id;
}
