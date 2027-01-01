import '../node-version.js';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const build = spawnSync(
  'cargo',
  ['build', '--release', '--locked', ...process.argv.slice(2)],
  { cwd: packageDir, stdio: 'inherit' },
);

if (build.error) {
  console.error(`Failed to run cargo: ${build.error.message}`);
  process.exit(1);
}
if (build.status !== 0) {
  process.exit(build.status ?? 1);
}

let libraryName;
if (process.platform === 'darwin') {
  libraryName = 'libax_db_s_node.dylib';
} else if (process.platform === 'win32') {
  libraryName = 'ax_db_s_node.dll';
} else if (process.platform === 'linux') {
  libraryName = 'libax_db_s_node.so';
} else {
  console.error(`Unsupported platform: ${process.platform}`);
  process.exit(1);
}

const builtPath = join(packageDir, 'target', 'release', libraryName);
if (!existsSync(builtPath)) {
  console.error(`Built library not found: ${builtPath}`);
  process.exit(1);
}

const targetPath = join(
  packageDir,
  `ax-db-s.${process.platform}-${process.arch}.node`,
);
copyFileSync(builtPath, targetPath);
if (process.platform !== 'win32') {
  chmodSync(targetPath, 0o755);
}
console.log(`Copied ${builtPath} -> ${targetPath}`);
