#!/usr/bin/env node
// Licensed under the Apache License, Version 2.0.

import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import { analyze, importSemanticModel, profileDataset, registerDataset } from '../index.mjs';
import { copyAnomalyMinimumDeviations } from '../src/anomaly-method.mjs';
import { copyComparisonDesign } from '../src/comparison-contract.mjs';
import { AnalysisError, check, fields, identifier, names, positive, requestBudget } from '../src/contract.mjs';
import { grpcConfiguration, serveGrpc } from '../src/grpc.mjs';
import { withLocalRead } from '../src/local.mjs';
import { createMcpSession, serveStdio } from '../src/mcp.mjs';
import { copyPopulationGate } from '../src/population-gate.mjs';
import metadata from '../package.json' with { type: 'json' };

const help = `akidb-a ${metadata.version}
Usage: akidb-a analyze|profile --database FILE --policy FILE < request.json
       akidb-a mcp --database FILE --policy FILE
       akidb-a serve --database FILE --policy FILE [--listen 127.0.0.1:7412]
       akidb-a import --input FILE --context FILE [--allow-partial]
The local operator selects both trusted files. Standard input accepts one JSON plan.
The mcp command serves Model Context Protocol tools over standard input and output.
The serve command requires AKIDB_A_GRPC_TOKEN and listens on loopback only.
The import command turns an Ossie document or a dbt semantic manifest into drafts to review.
Install @duckdb/node-api@${metadata.peerDependencies['@duckdb/node-api']} to use this runner.
`;

// Wait for a stalled stdout reader to drain after a signal before forcing exit.
const exitDelay = 2_000;
let signalReceived = false;
let signalAt = 0;

async function json(stream, limit, code) {
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      check(size <= limit, 'LIMIT_EXCEEDED');
      chunks.push(chunk);
    }
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    return JSON.parse(decoded);
  } catch (error) {
    if (error instanceof AnalysisError) throw error;
    throw new AnalysisError(code);
  }
}

function policyFor(input) {
  try {
    fields(input, ['model', 'workspace_id', 'metrics', 'dimensions', 'profiles', 'snapshot', 'budget'],
      ['constraints', 'allow_ratio_contributions', 'comparison_design', 'population_gate', 'retain_for_replay',
        'anomaly_minimum_deviations']);
    const { model, ...policy } = input;
    const dataset = registerDataset(model);
    check(identifier(policy.workspace_id));
    for (const key of ['allow_ratio_contributions', 'retain_for_replay']) {
      if (Object.hasOwn(policy, key)) check(typeof policy[key] === 'boolean');
    }
    names(policy.metrics, Object.keys(dataset.metrics));
    if (Object.hasOwn(policy, 'anomaly_minimum_deviations')) {
      policy.anomaly_minimum_deviations = copyAnomalyMinimumDeviations(policy.anomaly_minimum_deviations, policy.metrics);
    }
    names(policy.dimensions, Object.keys(dataset.dimensions));
    names(policy.profiles, policy.dimensions);
    if (Object.hasOwn(policy, 'population_gate')) {
      const gate = copyPopulationGate(policy.population_gate, dataset);
      names([gate.metric], policy.metrics);
      names([gate.time_dimension], policy.dimensions);
    }
    if (Object.hasOwn(policy, 'comparison_design')) {
      const design = copyComparisonDesign(policy.comparison_design, dataset);
      names([design.metric], policy.metrics);
      names([design.group_dimension, design.unit_dimension], policy.dimensions);
    }
    fields(policy.snapshot, ['id', 'observed_at', 'complete'], ['coverage']);
    fields(policy.budget, ['max_rows', 'max_bytes', 'timeout_ms']);
    const { max_bytes, ...limits } = policy.budget;
    requestBudget(limits);
    check(positive(max_bytes) && max_bytes <= 32 * 1024 * 1024);
    return { ...policy, dataset };
  } catch {
    throw new AnalysisError('INVALID_POLICY');
  }
}

async function file(path, code) {
  try {
    const canonical = await realpath(path);
    check((await stat(canonical)).isFile(), code);
    return canonical;
  } catch {
    throw new AnalysisError(code);
  }
}

function engine() {
  const require = createRequire(import.meta.url);
  try {
    check(require('@duckdb/node-api/package.json').version === metadata.peerDependencies['@duckdb/node-api']);
    return { api: require('@duckdb/node-api') };
  } catch {
    throw new AnalysisError('ENGINE_UNAVAILABLE');
  }
}

/** Print the drafts and the report. Fail unless everything was converted or accepted. */
async function convert({ input, context, 'allow-partial': partial }) {
  const read = async (path, limit, code) => json(createReadStream(await file(path, code)), limit, code);
  const document = await read(input, 16 * 1024 * 1024, 'INVALID_DEFINITION');
  const result = importSemanticModel(document, await read(context, 1024 * 1024, 'INVALID_CONTEXT'));
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  check(result.complete || partial, 'INCOMPLETE_IMPORT');
}

// A signal or a closed input ends the server. Accepted requests settle first
// when the input closes and are cancelled by a signal.
async function serve(options, signal) {
  const session = createMcpSession(options);
  // Stop accepting requests when the command's signal aborts, but keep
  // flushing responses already queued to a client that is still reading.
  const drain = new AbortController();
  let timer;
  const stop = () => {
    session.close();
    process.stdin.destroy();
    timer = setTimeout(() => drain.abort(), exitDelay);
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    await serveStdio(session, process.stdin, process.stdout, drain.signal);
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    await session.close();
  }
}

async function main(args) {
  if (args.length === 1 && ['--version', '--help'].includes(args[0])) {
    process.stdout.write(args[0] === '--version' ? metadata.version + '\n' : help);
    return;
  }
  let options;
  try {
    options = parseArgs({ args, allowPositionals: true,
      options: { database: { type: 'string' }, policy: { type: 'string' }, input: { type: 'string' },
        context: { type: 'string' }, listen: { type: 'string' }, 'allow-partial': { type: 'boolean' } } });
  } catch {
    throw new AnalysisError('INVALID_REQUEST');
  }
  const { positionals, values } = options;
  const [command] = positionals;
  check(positionals.length === 1 && ['analyze', 'profile', 'mcp', 'serve', 'import'].includes(command));
  const importing = command === 'import';
  const serving = command === 'serve';
  check(serving || !Object.hasOwn(values, 'listen'));
  const given = Object.keys(values).filter(key => key !== 'allow-partial' && key !== 'listen');
  check(importing || !values['allow-partial']);
  check(given.length === 2 && (importing ? values.input && values.context : values.database && values.policy));
  if (importing) return convert(values);
  const policyPath = await file(values.policy, 'INVALID_POLICY');
  const policy = policyFor(await json(createReadStream(policyPath), 256 * 1024, 'INVALID_POLICY'));
  const grpc = serving ? grpcConfiguration(values.listen ?? '127.0.0.1:7412', process.env.AKIDB_A_GRPC_TOKEN) : null;
  const request = command === 'mcp' || serving ? null : await json(process.stdin, 64 * 1024, 'INVALID_REQUEST');
  const database = await file(values.database, 'INVALID_SOURCE');
  const controller = new AbortController();
  const cancel = () => {
    signalReceived = true;
    signalAt = performance.now();
    // The process is ending. A client that closes its end of stdout from here
    // on must not turn the exit into an unhandled stream error.
    process.stdout.on('error', () => {});
    controller.abort();
  };
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    if (command === 'mcp') {
      await withLocalRead(engine(), database, read =>
        serve({ policy, read, version: metadata.version }, controller.signal));
      return;
    }
    if (serving) {
      await withLocalRead(engine(), database, read =>
        serveGrpc({ policy, read, ...grpc }, controller.signal, port => {
          process.stderr.write(JSON.stringify({ port }) + '\n');
        }));
      return;
    }
    const action = command === 'profile' ? profileDataset : analyze;
    const result = await withLocalRead(engine(), database, read =>
      action(policy.dataset, request, { signal: controller.signal, authorize: () => ({ ...policy, read }) }));
    check(!controller.signal.aborted, 'CANCELLED');
    process.stdout.write(JSON.stringify(result) + '\n');
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  const known = error instanceof AnalysisError;
  const code = known ? error.code : 'EXECUTION_FAILED';
  process.stderr.write(JSON.stringify({ error: code }) + '\n');
  if (!known) {
    const detail = typeof error?.stack === 'string' && error.stack ? error.stack : String(error);
    process.stderr.write(detail + '\n');
  }
  process.exitCode = 1;
} finally {
  if (signalReceived && process.stdout.writableLength > 0) {
    const remaining = Math.max(0, exitDelay - (performance.now() - signalAt));
    setTimeout(() => process.exit(process.exitCode ?? 0), remaining).unref();
  }
}
