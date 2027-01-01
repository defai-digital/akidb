// Licensed under the Apache License, Version 2.0.

import '../src/node-version.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const driver = fileURLToPath(new URL('../bench/soak.mjs', import.meta.url));
const verifier = fileURLToPath(new URL('./qualify-soak.mjs', import.meta.url));

async function run(args, output, log) {
  const stdout = await open(output, 'wx', 0o600);
  try {
    const child = spawn(process.execPath, args, {
      stdio: ['ignore', stdout.fd, log.fd],
      // On POSIX, forward terminal interrupts once to the separate child
      // process so the driver can finish its receipt.
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    let interrupted = false;
    const interrupt = signal => {
      child.kill(interrupted ? 'SIGKILL' : signal);
      interrupted = true;
    };
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', interrupt);
    try {
      const [exit_code, signal] = await once(child, 'close');
      return { exit_code, signal };
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
    }
  } finally {
    await stdout.close();
  }
}

try {
  const option = { type: 'string', multiple: true };
  const { values: { output = [], hours = [], seconds = [] } } = parseArgs({
    options: { output: option, hours: option, seconds: option },
  });
  if (output.length !== 1 || !output[0] || hours.length + seconds.length !== 1) {
    throw new Error('ARGUMENTS');
  }
  const directory = resolve(output[0]);
  // Reserve the run directory before starting. A retry always uses new evidence files.
  await mkdir(directory, { mode: 0o700 });
  const receipt = join(directory, 'soak.json');
  const log = await open(join(directory, 'soak.log'), 'wx', 0o600);
  try {
    const duration = hours.length ? ['--hours', hours[0]] : ['--seconds', seconds[0]];
    const soak = await run([driver, ...duration, '--progress'], receipt, log);
    const inspection = soak.exit_code === 0
      ? await run([verifier, '--inspect', receipt], join(directory, 'inspection.json'), log)
      : null;
    await writeFile(join(directory, 'result.json'), JSON.stringify({ soak, inspection }) + '\n',
      { flag: 'wx', mode: 0o600 });
    if (inspection?.exit_code !== 0) process.exitCode = 1;
  } finally {
    await log.close();
  }
} catch (error) {
  console.error(JSON.stringify({ error: 'SOAK_RUN_FAILED', reason: error.code ?? error.message,
    usage: 'node scripts/run-soak.mjs --output new-directory (--seconds 1..3600 | --hours 1..24)' }));
  process.exitCode = 1;
}
