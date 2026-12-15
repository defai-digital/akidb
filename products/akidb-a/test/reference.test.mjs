// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { agentRuns, analyzeRuns, profileRuns } from 'akidb-a';
import { loadEngine, withDirect, withFixture, withOwner } from './support/duckdb.mjs';
import { host, request, seed, snapshot, table } from './support/runs.mjs';

const compareOwner = Boolean(process.env.AX_BI_ROOT);
const engine = loadEngine(compareOwner);
const routes = compareOwner ? [withDirect, withOwner] : [withDirect];

test('public metric definition and executable examples agree with the SDK', async () => {
  const path = new URL('../../../docs/product/akidb-a-prd.md', import.meta.url);
  const doc = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
  const definition = doc.match(/```yaml\n(metric: success_rate\n[\s\S]*?)\n```/)[1].split('\n');
  const metric = agentRuns.metrics.success_rate;
  const fields = {
    metric: 'success_rate', version: metric.version, source: agentRuns.dataset, grain: agentRuns.grain,
    eligible_outcomes: agentRuns.eligible_outcomes, numerator: metric.numerator,
    denominator: metric.denominator, aggregation: metric.aggregation,
    zero_denominator: metric.zero_denominator, unit: metric.unit, result_type: JSON.stringify(metric.type),
    rounding: metric.rounding, time_field: agentRuns.time_field, timezone: agentRuns.timezone,
    dimensions: agentRuns.dimensions,
  };
  const lines = Object.entries(fields).map(([key, value]) =>
    key + ': ' + (Array.isArray(value) ? '[' + value.join(', ') + ']' : value));
  assert.deepEqual(definition.sort(), lines.sort());
  const examples = doc.split('## 8. ')[1].split('## 9. ')[0];
  const [input, expected] = [...examples.matchAll(/```json\n([\s\S]*?)\n```/g)].map(m => JSON.parse(m[1]));
  const expectedTotal = JSON.parse(examples.match(/`(\{"success_rate":[^`]*\})`/)[1]);
  assert.deepEqual(expectedTotal, { success_rate: '0.20000000', run_count: '10' });
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const rollup = JSON.parse(readme.match(/```json\n([\s\S]*?)\n```/)[1]);
  await withFixture(engine, seed, async file => {
    for (const open of routes) await open(engine, file, async read => {
      const grouped = await analyzeRuns(input, host(read));
      assert.deepEqual(grouped.rows, expected);
      const total = await analyzeRuns({ ...input, group_by: [] }, host(read));
      assert.deepEqual(total.rows, [expectedTotal]);
      const allLevels = await analyzeRuns({ ...input, rollup: true }, host(read));
      assert.deepEqual(allLevels.rows, rollup);
    });
  });
});

test('run metrics and profiles match an independent Python reference on shuffled histories', async t => {
  const script = fileURLToPath(new URL('./support/history.py', import.meta.url));
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const { rows, cases, profiles } = JSON.parse(execFileSync(python, ['-B', script], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  }));
  assert.equal(cases.length, 992);
  assert.equal(profiles.length, 96);
  async function initialize(connection) {
    (await connection.run(table)).closeSync();
    for (let start = 0; start < rows.length; start += 80) {
      const batch = rows.slice(start, start + 80);
      const sql = batch.map(() => '(?, ?, ?::BIGINT, ?, ?, ?::TIMESTAMP, ?)').join(', ');
      const bindings = batch.flatMap(([workspace, run, revision, ...values]) =>
        [workspace, run, BigInt(revision), ...values]);
      (await connection.run('INSERT INTO agent_runs VALUES ' + sql, bindings)).closeSync();
    }
  }
  await withFixture(engine, initialize, async file => {
    for (const open of routes) await open(engine, file, async read => {
      let checked = 0;
      function grant({ workspace, cutoff, partitions }) {
        return host(read, {
          workspace_id: workspace, run_partitions: partitions,
          snapshot: { ...snapshot, cutoff_revision: BigInt(cutoff) },
        });
      }
      for (const [i, check] of cases.entries()) {
        const result = await analyzeRuns({ ...request, ...check.plan }, grant(check));
        assert.deepEqual(result.rows, check.expected, `${open.name}, case ${i}, cutoff ${check.cutoff}`);
        checked += result.rows.length;
      }
      const { dataset, mode, budget } = request;
      for (const [i, check] of profiles.entries()) {
        const result = await profileRuns({ dataset, mode, budget, ...check.plan }, grant(check));
        const label = `${open.name}, profile ${i}, cutoff ${check.cutoff}`;
        assert.deepEqual(result.rows, check.expected, label);
        assert.deepEqual(result.profile, check.summary, label);
        assert.deepEqual(result.warnings, check.warnings, label);
      }
      t.diagnostic(`${open.name} verified ${cases.length} plans (${checked} rows) and ${profiles.length} profiles from ${rows.length} deliveries`);
    });
  });
});
