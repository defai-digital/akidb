// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { analyze, importSemanticModel, registerDataset } from 'akidb-a';
import { policy } from './support/catalog.mjs';
import { loadEngine, withDirect, withFixture } from './support/duckdb.mjs';
import { context, expected, manifest, osi, tables } from './support/import.mjs';
import { executable } from './support/mcp.mjs';

const period = { start: '2025-01-01', end_exclusive: '2027-01-01', timezone: 'UTC' };
const weeks = { ...period, start: '2024-12-30', end_exclusive: '2027-01-04' };

for (const document of [manifest, osi]) {
  const { format, drafts: [draft], report } = importSemanticModel(document, context);

  test(`metrics imported from ${format} return the answers MetricFlow gave`, async t => {
    const model = registerDataset(draft);
    const engine = loadEngine();
    await withFixture(engine, tables, file => withDirect(engine, file, async read => {
      let compared = 0;
      const grant = { ...policy, dataset: model, constraints: [], metrics: Object.keys(model.metrics),
        dimensions: Object.keys(model.dimensions), read };
      for (const { metrics: names, group_by, rows } of expected) {
        // An OSI file written by dbt holds a plain sum for a cumulative metric.
        const metrics = names.filter(name => report.some(entry =>
          entry.name === name && entry.status === 'converted') && !(format === 'ossie' && name === 'revenue_mtd'));
        if (!metrics.length) continue;
        const key = group_by.replace('metric_time', 'ordered_at').replace('order__', '')
          .replace('customer__', format === 'dbt' ? 'customer__' : 'customers__');
        const result = await analyze(model, { dataset: model.dataset, version: model.version, mode: 'exact', metrics,
          group_by: [key], period: group_by.endsWith('week') ? weeks : period,
          budget: { max_rows: 1000, timeout_ms: 5000 } }, { authorize: () => grant });
        const answers = new Map(result.rows.map(row => [row[key], row]));
        for (const [label, ...values] of rows) {
          const row = answers.get(group_by.startsWith('metric_time') ? label.slice(0, 10) : label);
          for (const name of metrics) {
            const value = values[names.indexOf(name)];
            if (!row) {
              // MetricFlow also lists later periods that hold only an offset value.
              assert.ok(label >= period.end_exclusive, label);
              continue;
            }
            if (value === null) assert.ok([null, '0'].includes(row[name]), `${label} ${name}`);
            else assert.ok(Math.abs(row[name] - value) <= 1e-8 * Math.max(1, Math.abs(value)), `${label} ${name}`);
            compared++;
          }
        }
      }
      assert.ok(compared > (format === 'dbt' ? 1300 : 300));
      t.diagnostic(`${format}: ${compared} values`);
    }));
  });
}

test('the import command prints a draft and fails on a partial conversion unless accepted', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'akidb-a-import-'));
  try {
    const paths = {};
    for (const [name, value] of Object.entries({ manifest, context, huge: 'x'.repeat(17 * 1024 * 1024), empty: {} })) {
      paths[name] = join(directory, name + '.json');
      await writeFile(paths[name], JSON.stringify(value));
    }
    const run = (...args) => spawnSync(process.execPath, [executable, 'import', ...args],
      { encoding: 'utf8', timeout: 20_000, maxBuffer: 1 << 26 });
    const files = ['--input', paths.manifest, '--context', paths.context];
    const partial = run(...files);
    assert.equal(partial.status, 1);
    assert.deepEqual(JSON.parse(partial.stderr), { error: 'INCOMPLETE_IMPORT' });
    const accepted = run(...files, '--allow-partial');
    assert.equal(accepted.status, 0);
    assert.equal(accepted.stdout, partial.stdout);
    assert.deepEqual(JSON.parse(accepted.stdout), JSON.parse(JSON.stringify(importSemanticModel(manifest, context))));
    for (const [args, error] of [
      [['--input', paths.huge, '--context', paths.context], 'LIMIT_EXCEEDED'],
      [['--input', paths.empty, '--context', paths.context], 'INVALID_DEFINITION'],
      [['--input', paths.manifest, '--context', paths.empty], 'INVALID_CONTEXT'],
      [['--input', join(directory, 'missing'), '--context', paths.context], 'INVALID_DEFINITION'],
      [['--input', paths.manifest], 'INVALID_REQUEST'], [[...files, '--database', 'x'], 'INVALID_REQUEST'],
    ]) {
      const { status, stdout, stderr } = run(...args);
      assert.deepEqual([status, stdout, JSON.parse(stderr)], [1, '', { error }]);
    }
  } finally {
    await rm(directory, { recursive: true });
  }
});
