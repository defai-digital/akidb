// Licensed under the Apache License, Version 2.0.

import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { definition } from '../verified-fixtures.mjs';

export const legacyCommit = '55d87e4214205b9e5c98d4f27b237ff9397dc2ea'; // v2.5.0
const legacyTree = 'bab45ab50dc4407f226c667f2dabe1543e6465c2';

function check(condition, code = 'INVALID_REQUEST') {
  if (!condition) throw Object.assign(new Error(code), { code });
}

export async function withLegacy(run) {
  const gitRoot = new URL('../../../../', import.meta.url);
  const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: gitRoot, env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
    timeout: 5000, maxBuffer: 4 * 1024 * 1024,
  });
  check(git('rev-parse', '--verify', legacyCommit + '^{commit}').toString().trim() === legacyCommit &&
    git('rev-parse', legacyCommit + ':products/akidb-a').toString().trim() === legacyTree, 'INVALID_SOURCE');
  const directory = await mkdtemp(join(tmpdir(), 'akidb-a-b3-'));
  try {
    // tar can finish at the end marker while Node is still writing padding to stdin.
    const archive = git('archive', legacyTree, 'index.mjs', 'package.json', 'src');
    await writeFile(join(directory, 'legacy.tar'), archive, { flag: 'wx', mode: 0o600 });
    execFileSync('tar', ['-xf', 'legacy.tar'], { cwd: directory, timeout: 5000 });
    const url = path => pathToFileURL(join(directory, path));
    const { version } = JSON.parse(await readFile(url('package.json'), 'utf8'));
    check(version === '1.1.0-rc.1', 'INVALID_SOURCE');
    const [sdk, { createMcpSession }] = await Promise.all([import(url('index.mjs')), import(url('src/mcp.mjs'))]);
    return await run({ createMcpSession, model: sdk.registerDataset(definition), version });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const tools = new Map([['aggregate', 'query_metrics'], ['compare', 'compare_periods'],
  ['explain', 'explain_change'], ['profile', 'profile_dimension']]);

function toolArguments(goal, grant, action) {
  check(action && Object.getPrototypeOf(action) === Object.prototype && tools.has(action.tool));
  const { tool, by, window } = action;
  const oneWindow = tool === 'aggregate' || tool === 'profile';
  const keys = oneWindow ? ['tool', 'by', 'window'] : ['tool', 'by'];
  const supplied = Reflect.ownKeys(action);
  check(supplied.length === keys.length && supplied.every(key => keys.includes(key)));
  check(Array.isArray(by) && by.length <= 3 && new Set(by).size === by.length &&
    [...by].every(name => typeof name === 'string'));
  const day = tool === 'aggregate' && by.length === 1 && by[0] === 'day' && goal.time_dimension === 'day';
  check(by.every(name => (day || (name !== 'day' && goal.allowed_dimensions?.includes(name))) &&
    grant.dimensions.includes(name)) && grant.metrics.includes(goal.metric), 'ACCESS_DENIED');
  const { metric, period: current, baseline_period: previous } = goal;
  if (oneWindow) {
    check(window === 'baseline' || window === 'assessment');
    const period = window === 'baseline' ? previous : current;
    check(period);
    if (tool === 'profile') {
      check(by.length === 1);
      check(goal.goal === 'profile_quality' && grant.profiles.includes(by[0]), 'ACCESS_DENIED');
      return { period, dimension: by[0] };
    }
    return { period, metrics: [metric], group_by: by };
  }
  check(goal.goal === 'diagnose_change', 'ACCESS_DENIED');
  check(current && previous);
  if (tool === 'explain') {
    check(by.length > 0);
    return { metric, dimensions: by, current, previous };
  }
  return { metrics: [metric], group_by: by, current, previous };
}

/** Run one bounded, local session from the released low-level MCP surface. */
export async function runB3({ goal, grant, read, signal, legacy }, action) {
  check(!signal?.aborted, 'CANCELLED');
  const args = toolArguments(goal, grant, action);
  const { tool } = action;
  // The released MCP runtime defaults to a zero-byte result cache. Each
  // action has a fresh session whose SQL is sent to the controller's owner.
  const session = legacy.createMcpSession({ policy: { ...grant, dataset: legacy.model }, read,
    version: legacy.version });
  const request = { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: tools.get(tool), arguments: args } };
  const cancel = () => { void session.handle({ jsonrpc: '2.0', method: 'notifications/cancelled',
    params: { requestId: request.id } }); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const response = await session.handle(request);
    check(!signal?.aborted, 'CANCELLED');
    const result = response?.result;
    check(result?.structuredContent, 'EXECUTION_FAILED');
    const value = result.structuredContent;
    check(!result.isError, value.error);
    if (tool === 'profile') {
      const { profile: { row_count, missing, distinct }, rows } = value;
      return { profile: { row_count, missing, distinct, rows } };
    }
    if (tool === 'explain') {
      const { before_total, after_total, difference, contributions } = value;
      return { before_total, after_total, difference, contributions };
    }
    return { rows: value.rows };
  } finally {
    signal?.removeEventListener('abort', cancel);
    await session.close();
  }
}
