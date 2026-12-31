// Licensed under the Apache License, Version 2.0.

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Node resolves a script's module URL through symlinks by default, while
// argv can retain the caller's spelling. Older Node 24 builds lack main.
export function isEntry(meta, script = process.argv[1]) {
  if (typeof meta.main === 'boolean') return meta.main;
  if (!script) return false;
  const file = fileURLToPath(meta.url);
  if (file === script) return true;
  try { return realpathSync.native(file) === realpathSync.native(script); }
  catch { return false; } // For example, a module imported from stdin.
}
