// Licensed under the Apache License, Version 2.0.

// Opt-in, offline comparison over the synthetic sales holdout. The model
// process has no tool dispatcher or database connection.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { registerDataset } from '../../index.mjs';
import { isPinnedEngine, loadedNative, nativeSource } from '../../scripts/native-engine.mjs';
import { qualificationManifest } from '../../scripts/qualification-manifest.mjs';
import { limits, loadEngine, withFixture } from '../../test/support/duckdb.mjs';
import { isEntry } from '../entry.mjs';
import { gradeAnswer, projectAnswer } from '../verified-answer.mjs';
import { definition, policy } from '../verified-fixtures.mjs';
import { gradeSession, salesFixture } from '../verified-grader.mjs';
import { prepareHandoff, recoverHandoff, scoreHandoff } from '../verified-handoff.mjs';
import { runSdk } from '../verified.mjs';
import { withMeasuredRead } from './measured-read.mjs';
import { legacyCommit, withLegacy } from './tools-b3.mjs';
import { generation, tools, workflow } from './workflow.mjs';

const source = name => readFileSync(new URL(name, import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const prompt = source('prompt.md').toString('utf8');
export const parameters = Object.freeze({ repetitions: 1, max_tokens: 24_576, timeout_ms: 120_000 });

export function sourceDigests(preview = false) {
  const files = ['run.mjs', 'workflow.mjs', 'generate.py', 'measured-read.mjs', '../entry.mjs', '../verified.mjs',
    '../verified-fixtures.mjs', '../verified-handoff.mjs', '../verified-answer.mjs', '../verified-grader.mjs'];
  if (preview) files.push('../preview-fixtures.mjs');
  return Object.fromEntries(files.map(name => [name, sha(source(name))]));
}

async function withModel(folder, jsonStop, run) {
  const worker = fileURLToPath(new URL('generate.py', import.meta.url));
  const child = spawn('python3', ['-u', worker, resolve(folder)], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const closed = new Promise(resolve => {
    child.on('error', () => resolve(-1));
    child.on('close', resolve);
  });
  child.stdin.on('error', () => child.kill());
  async function receive() {
    const timer = setTimeout(() => child.kill('SIGKILL'), parameters.timeout_ms + 30_000);
    try {
      const line = await lines.next();
      assert.ok(!line.done, 'Local model worker stopped');
      return JSON.parse(line.value);
    } finally { clearTimeout(timer); }
  }
  let result;
  try {
    const model = await receive();
    assert.match(model.model_revision, /^[a-f0-9]{64}$/);
    result = await run({ ...model, json_stop: jsonStop }, request => {
      child.stdin.write(JSON.stringify({ ...request, json_stop: jsonStop }) + '\n');
      return receive();
    });
  } finally {
    child.stdin.end();
    const stop = setTimeout(() => child.kill('SIGKILL'), 5000);
    try { await closed; } finally { clearTimeout(stop); }
  }
  assert.equal(await closed, 0);
  return result;
}

function prepare(save, model, versions, native, preview) {
  const hardware = { platform: process.platform, arch: process.arch, kernel: release(),
    cpu: cpus()[0].model, processors: cpus().length, memory_bytes: totalmem() };
  const runtime = { ...versions, native, limits, generation, node: process.version, model, sdk_sha256: qualificationManifest().sdk_sha256,
    files: sourceDigests(preview) };
  const toolHash = group => save(group + '-tools.json', { tools: tools[group],
    implementation: group === 'B2' ? 'bounded-duckdb-sql' : legacyCommit,
    adapter_sha256: sha(source('tools-' + group.toLowerCase() + '.mjs')) });
  const profile = { model: 'local-mlx', model_revision: model.model_revision,
    hardware_sha256: save('hardware.json', hardware), runtime_sha256: save('runtime.json', runtime),
    prompt_sha256: save('prompt.md', prompt), b2_tools_sha256: toolHash('B2'), b3_tools_sha256: toolHash('B3'),
    ...parameters };
  const { challenge, operator } = prepareHandoff(profile, { preview });
  save('challenge.json', challenge);
  save('operator.json', operator);
  const batch = group => ({ format: 'akidb-a-verified-observations-v1', challenge_sha256: challenge.challenge_sha256,
    group, profile, tools_sha256: group === 'B2' ? profile.b2_tools_sha256 : profile.b3_tools_sha256,
    implementation: group === 'B2' ? 'bounded-duckdb-sql' : legacyCommit, ...versions, observations: [] });
  return { challenge, operator, batches: { B2: batch('B2'), B3: batch('B3') } };
}

// A new read-only handle per task and arm keeps DuckDB's block cache private.
// Host telemetry queries are excluded from the owner read count.
export async function measure(api, file, run) {
  const scans = [];
  const value = await withMeasuredRead({ api, limits }, file, row => scans.push(row), run);
  assert.equal(scans.length, value.measures.queries);
  assert.ok(scans.every(row => row.complete), 'Missing telemetry for an owner read');
  const total = key => scans.reduce((n, item) => n + item[key], 0);
  value.measures.scanned_bytes = total('physical_read_bytes');
  return { ...value, scans, rows_scanned: total('rows_scanned') };
}

async function observeSdk(entry, dataset, grant, read) {
  let queries = 0;
  const { session, elapsed_ms } = await runSdk(entry.goal, { ...grant, dataset },
    (...args) => { queries++; return read(...args); });
  const answer = projectAnswer(session);
  const { correct } = gradeAnswer(entry, answer);
  const grade = gradeSession(entry, JSON.parse(JSON.stringify(session)));
  return { answer, correct, verified: grade.correct, measures: { queries, workflow_ms: elapsed_ms } };
}

async function capture(output, model, generate, legacy, fixture) {
  const save = (name, value) => {
    const bytes = typeof value === 'string' ? value : JSON.stringify(value) + '\n';
    writeFileSync(join(output, name), bytes, { flag: 'wx', mode: 0o600 });
    return sha(bytes);
  };
  const { api, versions } = loadEngine();
  const dataset = registerDataset(definition);
  return withFixture({ api }, fixture.seedSql, async file => {
    const id = await withMeasuredRead({ api, limits }, file, () => {}, read => nativeSource(read, versions.duckdb));
    const native = loadedNative(id);
    assert.ok(isPinnedEngine(native));
    const { challenge, operator, batches } = prepare(save, model, versions, native, fixture.preview);
    const { entries } = recoverHandoff(operator);
    const sdk = [];
    try {
      for (const [index, task] of challenge.tasks.entries()) {
        const { task_id } = task;
        const entry = entries.get(task_id);
        const grant = { ...policy, ...entry.grant, allow_ratio_contributions: entry.allow_ratio_contributions };
        for (const group of index % 2 ? ['B3', 'B2'] : ['B2', 'B3']) {
          const trial = await measure(api, file, read => workflow({
            task, group, prompt, profile: operator.profile, grant, legacy, read, generate,
          }));
          const trace_sha256 = save(group + '-' + task_id + '.json', { task_id, group, ...trial });
          batches[group].observations.push({ task_id, repetition: 1, trace_sha256,
            answer: trial.answer, measures: trial.measures });
        }
        const trial = await measure(api, file, read => observeSdk(entry, dataset, grant, read));
        sdk.push({ task_id, ...trial });
        process.stderr.write('Captured ' + (index + 1) + '/' + challenge.tasks.length + ' matched tasks\n');
      }
    } finally {
      // Keep completed slots on failure. Only a complete run earns scores.json.
      save('B4.json', sdk);
      for (const [group, batch] of Object.entries(batches)) save(group + '.json', batch);
    }
    const scores = scoreHandoff(operator, Object.values(batches));
    assert.ok(scores.paired && sdk.length === challenge.tasks.length);
    save('scores.json', scores);
    return scores;
  });
}

if (isEntry(import.meta)) {
  const { positionals: [folder, output, ...extra], values } = parseArgs({
    options: { 'json-stop': { type: 'boolean', default: false }, preview: { type: 'boolean', default: false } },
    allowPositionals: true,
  });
  if (!folder || !output || extra.length) {
    console.error('Usage: node bench/capture/run.mjs [--preview] [--json-stop] LOCAL_MLX_MODEL NEW_DIRECTORY');
    process.exitCode = 2;
  } else {
    const fixture = salesFixture(values.preview);
    mkdirSync(output, { mode: 0o700 });
    const result = await withLegacy(legacy => withModel(folder, values['json-stop'],
      (model, generate) => capture(output, model, generate, legacy, fixture)));
    console.log(JSON.stringify(result));
  }
}
