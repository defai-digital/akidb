import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'akidb-s-node-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

export function dbPath(dir, name = 'test.db') {
  return join(dir, name);
}

export function expectCode(code) {
  return (error) => {
    assert.equal(error?.code, code);
    return true;
  };
}

export function expectInvalidArgument(error) {
  assert.ok(error instanceof TypeError, 'expected a TypeError');
  assert.equal(error.code, 'AKIDB_S_INVALID_ARGUMENT');
  return true;
}
