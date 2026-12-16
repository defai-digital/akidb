// Licensed under the Apache License, Version 2.0.

import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { buildReport, freezeManifest, measurements, observationFormat } from './agentic-framework.mjs';

const help = `Usage: node bench/agentic.mjs --native PATH [--observations PATH ...] [--manifest-only]

Generate the native receipt with npm run bench:acceleration -- --baseline.
--manifest-only requires --native and prints the frozen task and answer manifest.
Pass one observations JSON file per group and mode. Nothing calls a live model.

Observations format: ${observationFormat}
Envelope: format, manifest_sha256, group (B2/B3/B4), mode (llm/deterministic),
implementation, duckdb_version, machine, concurrency, repetition_count, model ({id, version}
or null), prompt_sha256 (the common prompt, or null), budget ({timeout_ms, max_queries, max_tokens}),
and observations, one row per fixture_id, task_id and repetition (starting at 1).
Each row supplies outcome (answered/refused/partial/error), rows or reason,
evidence_sha256 (fixture digest), and measures with these keys:
  ${measurements.join(', ')}
Use null for unmeasured fields. Workflow time, query count and token counts
are required. Use zero for token counts and budgets in deterministic mode.
`;

async function load(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read JSON from ${path}: ${error.message}`);
  }
}

try {
  const { values } = parseArgs({ options: {
    native: { type: 'string' }, observations: { type: 'string', multiple: true },
    'manifest-only': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) process.stdout.write(help);
  else {
    if (!values.native) throw new Error('--native PATH is required. Run with --help for usage.');
    if (values['manifest-only'] && values.observations?.length) {
      throw new Error('Use --manifest-only without observations.');
    }
    const native = await load(values.native);
    const report = values['manifest-only'] ? freezeManifest(native)
      : buildReport(native, await Promise.all((values.observations ?? []).map(load)));
    console.log(JSON.stringify(report, null, 2));
  }
} catch (error) {
  console.error(`Agentic benchmark: ${error.message}`);
  process.exitCode = 1;
}
