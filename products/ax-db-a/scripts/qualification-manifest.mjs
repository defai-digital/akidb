// Licensed under the Apache License, Version 2.0.

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const required = [
  'analysis', 'analysis-contracts', 'catalog-query', 'catalog', 'contract', 'evidence', 'execution', 'local',
  'refresh-store', 'refresh', 'run-query', 'runs', 'runtime', 'series', 'statistics', 'student',
].map(name => 'src/' + name + '.mjs');

export function qualificationManifest() {
  // The package receipt covers runtime code, declarations, wire contracts
  // and the source lock. Track bench inputs separately from that SDK digest.
  const sources = readdirSync(new URL('src/', root), { recursive: true })
    .filter(name => /\.(?:mjs|mts|proto)$/.test(name))
    .map(name => 'src/' + name.replaceAll('\\', '/'));
  const sdk = [...new Set([
    'index.mjs', 'bin/ax-db-a.mjs', 'package.json', 'package-lock.json', ...required, ...sources,
    'src/analysis-contracts.d.mts', 'src/proto/analytics.proto',
    ...['index', 'catalog', 'evidence', 'refresh', 'runtime', 'statistics'].map(name => name + '.d.mts'),
    ...readdirSync(root).filter(name => name.endsWith('.d.mts')),
  ])].sort();
  const names = [...sdk, 'bench/soak.mjs', 'bench/soak-analysis.mjs', 'scripts/qualification-manifest.mjs',
    'scripts/native-engine.mjs', 'scripts/native-pins.json', 'scripts/qualify-soak.mjs', 'scripts/soak-duration.mjs',
    'test/support/duckdb.mjs', 'test/support/runs.mjs'];
  const files = Object.fromEntries(names.map(name => [name, digest(readFileSync(new URL(name, root)))]));
  return {
    files,
    sdk_sha256: digest(JSON.stringify(sdk.map(name => [name, files[name]]))),
    package_lock_sha256: files['package-lock.json'],
  };
}
