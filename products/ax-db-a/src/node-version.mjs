// Licensed under the Apache License, Version 2.0.

import { execFileSync } from 'node:child_process';

if (!(Number(process.versions.node.split('.')[0]) >= 26)) {
  throw new Error(`AX DB requires Node.js 26 or later (running ${process.version})`);
}

if (process.platform === 'darwin') {
  const version = execFileSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim();
  if (!(Number(version.split('.')[0]) >= 27)) {
    throw new Error(`AX DB requires macOS 27 or later (running ${version})`);
  }
}
