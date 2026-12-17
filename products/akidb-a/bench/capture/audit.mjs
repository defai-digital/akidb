// Licensed under the Apache License, Version 2.0.

// Replay a trusted local synthetic capture without starting an LLM. Keep
// observed time, tokens and physical I/O separate from replayed answers.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerDataset } from '../../index.mjs';
import { isPinnedEngine, loadedNative, nativeSource } from '../../scripts/native-engine.mjs';
import { qualificationManifest } from '../../scripts/qualification-manifest.mjs';
import { limits, loadEngine, withDirect, withFixture } from '../../test/support/duckdb.mjs';
import { gradeAnswer, projectAnswer } from '../verified-answer.mjs';
import { definition, policy, seedSql } from '../verified-fixtures.mjs';
import { gradeSession } from '../verified-grader.mjs';
import { recoverHandoff, scoreHandoff } from '../verified-handoff.mjs';
import { runSdk } from '../verified.mjs';
import { legacyCommit, withLegacy } from './tools-b3.mjs';
import { generation, tools, workflow } from './workflow.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const source = name => readFileSync(new URL(name, import.meta.url));
const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0);
const count = n => Number.isSafeInteger(n) && n >= 0;
const duration = n => Number.isFinite(n) && n >= 0;

function summarize(pairs) {
  const fields = ['queries', 'scanned_bytes', 'workflow_ms'];
  const totals = Object.fromEntries(fields.map(field => [field, { baseline: 0, candidate: 0 }]));
  let wins = 0, ties = 0;
  for (const pair of pairs) {
    assert.equal(typeof pair.bothCorrectAndInBudget, 'boolean');
    for (const side of ['baseline', 'candidate']) {
      const row = pair[side];
      assert.ok(count(row.queries) && count(row.scanned_bytes) && duration(row.workflow_ms) && row.workflow_ms > 0);
      for (const field of fields) totals[field][side] += row[field];
      assert.ok(count(totals.queries[side]) && count(totals.scanned_bytes[side]) && duration(totals.workflow_ms[side]));
    }
    if (pair.candidate.queries < pair.baseline.queries) wins++;
    else if (pair.candidate.queries === pair.baseline.queries) ties++;
  }
  const { baseline, candidate } = totals.queries;
  return { count: pairs.length, ...totals, query_saving: baseline ? 1 - candidate / baseline : null,
    query_wins: wins, query_ties: ties, query_losses: pairs.length - wins - ties };
}

export function pairedCost(pairs) {
  assert.ok(Array.isArray(pairs));
  return { all: summarize(pairs), both_correct_and_in_budget: summarize(pairs.filter(pair => pair.bothCorrectAndInBudget)) };
}

function inspectScans({ scans, measures, rows_scanned }) {
  assert.ok(count(measures.queries) && count(measures.scanned_bytes) && count(rows_scanned));
  assert.ok(duration(measures.workflow_ms) && measures.workflow_ms > 0);
  assert.equal(scans.length, measures.queries);
  assert.equal(new Set(scans.map(row => row.query_id)).size, scans.length);
  assert.ok(scans.every(row => row.complete === true && typeof row.query_id === 'string' && /^\d+$/.test(row.query_id) &&
    row.spill_bytes === 0 && count(row.physical_read_bytes) && count(row.rows_scanned)));
  assert.equal(sum(scans, 'physical_read_bytes'), measures.scanned_bytes);
  assert.equal(sum(scans, 'rows_scanned'), rows_scanned);
}

// Only replay the model's recorded replies. The host regenerates the prompt,
// grants and results, using the same bounded SQL and MCP adapters.
export async function replayTrace(context, trace) {
  const { messages, turns, measures, tool_ms } = trace;
  inspectScans(trace);
  assert.equal(trace.task_id, context.task.task_id);
  assert.equal(trace.group, context.group);
  assert.ok(turns.length <= generation.max_turns && turns.every(turn => duration(turn.model_ms)));
  // An interrupted tool batch does not say which result was in flight.
  // Never guess a completion boundary or turn a timeout into an answer.
  if (trace.reason === 'timeout' && turns.at(-1)?.finish_reason !== 'timeout') {
    throw new Error('UNRECORDED_TIMEOUT_BOUNDARY');
  }
  const model_ms = sum(turns, 'model_ms');
  assert.ok(duration(tool_ms) && model_ms + tool_ms <= measures.workflow_ms + 0.01);
  let cursor = 0;
  const replay = await workflow({ ...context, generate: async request => {
    const index = 2 * cursor + 2;
    assert.deepEqual(request.messages, messages.slice(0, index));
    assert.equal(messages[index].role, 'assistant');
    const { input_tokens, output_tokens, finish_reason } = turns[cursor++];
    assert.ok(['stop', 'length', 'timeout'].includes(finish_reason));
    assert.ok(output_tokens <= request.max_output && input_tokens + output_tokens <= request.max_tokens);
    return { input_tokens, output_tokens, finish_reason, text: messages[index].content };
  } });
  assert.equal(cursor, turns.length);
  assert.deepEqual(replay.messages, messages);
  assert.deepEqual(replay.answer, trace.answer);
  assert.equal(replay.reason, trace.reason);
  for (const key of ['queries', 'tool_calls', 'input_tokens', 'output_tokens']) {
    assert.equal(replay.measures[key], measures[key], key);
  }
  return model_ms;
}

// Match Python's json.dumps(sort_keys=True, separators=(',', ':')) for
// relative file names, including non-ASCII characters and integer-like names.
function revision(files) {
  const names = Object.keys(files).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  for (const name of ['config.json', 'model.safetensors', 'tokenizer.json']) assert.ok(names.includes(name));
  const fields = names.map(name => {
    assert.match(files[name], /^[a-f0-9]{64}$/);
    return JSON.stringify(name) + ':' + JSON.stringify(files[name]);
  });
  const json = '{' + fields.join(',') + '}';
  return sha(json.replace(/[\u007f-\uffff]/g, s => '\\u' + s.charCodeAt(0).toString(16).padStart(4, '0')));
}

function readCapture(directory) {
  function bytes(name, digest) {
    const filename = join(directory, name);
    const info = lstatSync(filename);
    assert.ok(info.isFile() && info.size <= 16 * 1024 * 1024);
    const data = readFileSync(filename);
    if (digest !== undefined) assert.equal(sha(data), digest, name);
    return data;
  }
  const file = (name, digest) => JSON.parse(bytes(name, digest));
  const operator = file('operator.json');
  const { entries, challenge } = recoverHandoff(operator);
  assert.deepEqual(file('challenge.json'), challenge);
  const { profile } = operator;
  assert.equal(profile.repetitions, 1);
  assert.equal(profile.model, 'local-mlx');
  assert.equal(profile.max_tokens, 24_576);
  assert.equal(profile.timeout_ms, 120_000);
  const prompt = bytes('prompt.md', profile.prompt_sha256);
  assert.deepEqual(prompt, source('prompt.md'));
  file('hardware.json', profile.hardware_sha256);
  const runtime = file('runtime.json', profile.runtime_sha256);
  assert.equal(runtime.sdk_sha256, qualificationManifest().sdk_sha256);
  assert.equal(runtime.model.model_revision, profile.model_revision);
  assert.equal(revision(runtime.model.files), profile.model_revision);
  if (Object.hasOwn(runtime.model, 'json_stop')) assert.equal(typeof runtime.model.json_stop, 'boolean');
  assert.deepEqual(runtime.generation, generation);
  assert.deepEqual(runtime.limits, limits);
  assert.equal(runtime.node, process.version);
  // The source list is local. A transcript cannot supply a file to read.
  const sources = ['run.mjs', 'workflow.mjs', 'generate.py', 'measured-read.mjs', '../verified.mjs',
    '../verified-fixtures.mjs', '../verified-handoff.mjs', '../verified-answer.mjs', '../verified-grader.mjs'];
  assert.deepEqual(runtime.files, Object.fromEntries(sources.map(name => [name, sha(source(name))])));
  const batches = ['B2', 'B3'].map(group => {
    const name = group.toLowerCase();
    assert.deepEqual(file(group + '-tools.json', profile[name + '_tools_sha256']), {
      tools: tools[group], implementation: group === 'B2' ? 'bounded-duckdb-sql' : legacyCommit,
      adapter_sha256: sha(source('tools-' + name + '.mjs')),
    });
    const batch = file(group + '.json');
    assert.equal(batch.group, group);
    return batch;
  });
  const scores = scoreHandoff(operator, batches);
  assert.ok(scores.paired);
  assert.deepEqual(scores, file('scores.json'));
  const sdk = file('B4.json');
  assert.equal(sdk.length, challenge.tasks.length);
  return { file, scores, challenge, entries, profile, runtime, batches, sdk, prompt: prompt.toString('utf8') };
}

function totals(rows) {
  const ms = rows.map(row => row.measures.workflow_ms).sort((a, b) => a - b);
  const percentile = p => ms[Math.ceil(p * ms.length) - 1];
  const measures = rows.map(row => row.measures);
  const result = { tasks: rows.length, queries: sum(measures, 'queries'),
    zero_read: measures.filter(m => !m.queries).length, rows_scanned: sum(rows, 'rows_scanned'),
    scanned_bytes: sum(measures, 'scanned_bytes'), workflow_ms: sum(measures, 'workflow_ms'),
    p50_ms: percentile(.5), p95_ms: percentile(.95), p99_ms: percentile(.99) };
  assert.ok(count(result.rows_scanned) && count(result.scanned_bytes) && duration(result.workflow_ms));
  return result;
}

async function audit(directory) {
  const { file, scores, challenge, entries, profile, runtime, batches, sdk, prompt } = readCapture(directory);
  const engine = loadEngine();
  const dataset = registerDataset(definition);
  const report = { challenge_sha256: challenge.challenge_sha256, model_revision: profile.model_revision,
    json_stop: runtime.model.json_stop ?? null, scores };
  const arms = batches.map(batch => ({ batch, rows: [], diagnoses: [], reasons: new Map(), model_ms: 0, tool_ms: 0 }));
  await withLegacy(legacy => withFixture(engine, seedSql, db => withDirect(engine, db, async read => {
    const native = loadedNative(await nativeSource(read, engine.versions.duckdb));
    assert.ok(isPinnedEngine(native));
    assert.deepEqual(runtime.native, native);
    for (const key of ['duckdb', 'node_api']) assert.equal(runtime[key], engine.versions[key]);
    for (const [i, task] of challenge.tasks.entries()) {
      const entry = entries.get(task.task_id);
      const grant = { ...policy, ...entry.grant, allow_ratio_contributions: entry.allow_ratio_contributions };
      const planner = sdk[i];
      assert.equal(planner.task_id, task.task_id);
      inspectScans(planner);
      let queries = 0;
      const { session } = await runSdk(entry.goal, { ...grant, dataset }, (...args) => { queries++; return read(...args); });
      const payload = JSON.parse(JSON.stringify(session));
      assert.deepEqual(projectAnswer(payload), planner.answer);
      assert.equal(queries, planner.measures.queries);
      assert.equal(gradeSession(entry, payload).correct, planner.verified);
      assert.equal(gradeAnswer(entry, planner.answer).correct, planner.correct);
      for (const arm of arms) {
        const { batch: { group, observations }, reasons } = arm;
        const item = observations[i];
        assert.equal(item.task_id, task.task_id);
        const trace = file(group + '-' + task.task_id + '.json', item.trace_sha256);
        assert.deepEqual(trace.measures, item.measures);
        assert.deepEqual(trace.answer, item.answer);
        arm.model_ms += await replayTrace({ task, group, grant, profile, legacy, read, prompt }, trace);
        arm.tool_ms += trace.tool_ms;
        arm.rows.push({ measures: trace.measures, rows_scanned: trace.rows_scanned });
        reasons.set(trace.reason, (reasons.get(trace.reason) ?? 0) + 1);
        if (entry.cohort === 'answerable' && task.goal.goal === 'diagnose_change') {
          const baseline = item.measures, candidate = planner.measures;
          // Handoff recovery derives max_queries from the frozen goal. The
          // deterministic planner makes no model calls and uses zero tokens.
          const within = m => m.queries <= task.max_queries && m.workflow_ms <= profile.timeout_ms;
          const bothCorrectAndInBudget = planner.correct && planner.verified && gradeAnswer(entry, item.answer).correct &&
            within(baseline) && within(candidate) && baseline.input_tokens + baseline.output_tokens <= profile.max_tokens;
          arm.diagnoses.push({ baseline, candidate, bothCorrectAndInBudget });
        }
      }
    }
  })));
  report.B4 = { ...totals(sdk), business_correct: sdk.filter(row => row.correct).length,
    expected_grades: sdk.filter(row => row.verified).length };
  for (const { batch, rows, diagnoses, reasons, model_ms, tool_ms } of arms) {
    report[batch.group] = { ...totals(rows), model_ms, tool_ms, reasons: Object.fromEntries(reasons),
      diagnosis: pairedCost(diagnoses) };
  }
  return report;
}

if (import.meta.main ?? (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  if (process.argv.length !== 3) {
    console.error('Usage: node bench/capture/audit.mjs CAPTURE_DIRECTORY');
    process.exitCode = 2;
  } else {
    try { console.log(JSON.stringify(await audit(process.argv[2]))); }
    catch (error) {
      // An assertion can contain the private transcript or operator mapping.
      console.error(error.message === 'UNRECORDED_TIMEOUT_BOUNDARY'
        ? 'A host timeout interrupted the workflow at an unknown point. Keep the original scores.'
        : 'Capture did not match the local source, runtime or replay.');
      process.exitCode = 1;
    }
  }
}
