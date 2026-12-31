// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { durationTargets } from './native-engine.mjs';
import { releaseHours } from './soak-duration.mjs';

// Bind an installed package to the original reports checked by the duration verifier.
export function releaseDurations(installedSdk, directory) {
  const verifier = fileURLToPath(new URL('./qualify-soak.mjs', import.meta.url));
  const files = durationTargets.map(target => resolve(directory, target + '.json'));
  const result = JSON.parse(execFileSync(process.execPath, [verifier, ...files], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }));
  assert.equal(result.platform_durations_verified, true);
  assert.equal(result.duration_hours, releaseHours);
  assert.equal(result.sdk_sha256, installedSdk);
  // The verifier accepts any order. The release filenames also identify the targets.
  assert.deepEqual(result.reports.map(report => report.platform), durationTargets);
  return Object.fromEntries(result.reports.map(report => [report.platform, report.sha256]));
}
