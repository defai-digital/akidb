// Licensed under the Apache License, Version 2.0.

import { AnalysisError, check, fields, freeze, identifier, items, positive } from './contract.mjs';
import { authorizeDataset, requireModel } from './catalog.mjs';
import { cellQuery, integrityQuery, validateIntegrity } from './catalog-query.mjs';
import { executePlan } from './execution.mjs';
import { compiledMetric, leafType, truncate } from './metrics.mjs';
import { digest, modelDigest } from './runtime.mjs';

const format = 1;
const coarser = { day: ['week', 'month', 'quarter', 'year'], week: [], month: ['quarter', 'year'],
  quarter: ['year'], year: [] };
const cellId = ({ fn, column, filter }) => JSON.stringify([fn, column, filter]);
const same = (a, b) => a.column === b.column && a.relationship === b.relationship;

// One stored column per distinct aggregate, in declaration order.
function cellsOf(model, rollup) {
  const cells = new Map();
  for (const name of rollup.metrics) {
    for (const { fn, column, filter } of compiledMetric(model, name).leaves) {
      const cell = { fn, column, filter };
      cells.set(cellId(cell), cell);
    }
  }
  return [...cells.values()];
}

// A rollup belongs to one model, snapshot and row policy. Bind it to the
// caller as well unless the host states that the policy version covers all
// row access, including any view behind the executor.
function identity(model, name, access, reuse, shared) {
  const { principal_id, policy_version, source_version, data_revision } = reuse;
  return digest([format, modelDigest(model), name, access.workspace, access.constraints, access.source.snapshot_id,
    source_version, data_revision, policy_version, shared ? null : principal_id]);
}

const relationOf = id => `main."akidb_a_${id.slice(0, 40)}"`;

function reuseOf(grant) {
  const keys = ['principal_id', 'policy_version', 'source_version', 'data_revision'];
  fields(grant.reuse, keys);
  check(keys.every(key => identifier(grant.reuse[key]) && grant.reuse[key].trim()));
  return grant.reuse;
}

function receiptsOf(model, input) {
  return items(input, 16).map(receipt => {
    fields(receipt, ['rollup', 'version', 'id', 'rows', 'shared']);
    const { rollup, version, id, rows, shared } = receipt;
    check(Object.hasOwn(model.rollups ?? {}, rollup) && positive(version) && typeof shared === 'boolean');
    check(typeof id === 'string' && /^[0-9a-f]{64}$/.test(id) && Number.isSafeInteger(rows) && rows >= 0);
    return { rollup, version, id, rows, shared };
  });
}

/** Decide whether stored cells prove the same answer, and how to read them. */
export function matchRollup(model, name, plan, window) {
  const rollup = model.rollups[name];
  const stored = rollup.dimensions.map(key => model.dimensions[key]);
  function locate(wanted) {
    const exact = stored.findIndex(d => same(d, wanted) && d.bucket === wanted.bucket);
    if (exact >= 0) return { index: exact };
    const index = stored.findIndex(d => same(d, wanted) && wanted.bucket &&
      (!d.bucket || coarser[d.bucket].includes(wanted.bucket)));
    return index >= 0 ? { index, bucket: wanted.bucket } : undefined;
  }
  const keys = new Map();
  for (const key of new Set([...plan.group_by, ...plan.filters.map(f => f.dimension)])) {
    const found = locate(model.dimensions[key]);
    if (!found) return;
    keys.set(key, found);
  }
  const cells = cellsOf(model, rollup);
  const positions = new Map(cells.map((cell, i) => [cellId(cell), i]));
  const leaves = plan.metrics.flatMap(metric => compiledMetric(model, metric).leaves);
  if (!leaves.every(leaf => positions.has(cellId(leaf)))) return;
  if (leaves.some(leaf => leaf.fn === 'count_distinct')) {
    // Distinct counts cannot be combined. Every group must be a single cell.
    const grouped = plan.group_by.map(key => keys.get(key));
    if (window || plan.grouping !== 'detail' || grouped.some(k => k.bucket) ||
        new Set(grouped.map(k => k.index)).size !== stored.length) return;
  }
  let time;
  if (plan.period) {
    const { start, end_exclusive } = plan.period;
    const days = [window?.lookback ?? start, end_exclusive];
    time = stored.findIndex(d => same(d, { column: model.time_field }) &&
      (!d.bucket || days.every(day => truncate(day, d.bucket) === day)));
    if (time < 0) return;
  }
  const columns = [...stored.map((d, i) => ({ name: 'k' + i, type: d.type })),
    ...cells.map((cell, i) => ({ name: 'v' + i, type: leafType(model, cell) }))];
  const text = i => `r.k${i}` + (stored[i].type === 'VARCHAR' ? ' COLLATE "binary"' : '');
  return {
    columns, time: `r.k${time}`, timeType: stored[time]?.type,
    key(dimension) {
      const { index, bucket } = keys.get(dimension);
      return bucket ? `date_trunc('${bucket}', r.k${index})::DATE` : text(index);
    },
    cell: leaf => 'v' + positions.get(cellId(leaf)),
  };
}

/** Choose the smallest current rollup that can answer the plan exactly. */
export function chooseRollup(model, plan, access, grant) {
  if (grant.rollups === undefined) return;
  let receipts;
  let reuse;
  try {
    receipts = receiptsOf(model, grant.rollups);
    reuse = reuseOf(grant);
  } catch {
    throw new AnalysisError('ACCESS_DENIED');
  }
  if (!receipts.length) return { reason: 'NOT_BUILT' };
  let reason = 'NO_MATCH';
  for (const receipt of receipts.toSorted((a, b) => a.rows - b.rows)) {
    const found = matchRollup(model, receipt.rollup, plan, access.window);
    if (!found) continue;
    if (receipt.version !== model.rollups[receipt.rollup].version ||
        receipt.id !== identity(model, receipt.rollup, access, reuse, receipt.shared)) {
      reason = 'STALE';
      continue;
    }
    return { source: { ...found, relation: relationOf(receipt.id), rows: receipt.rows },
      rollup: receipt.rollup, version: receipt.version };
  }
  return { reason };
}

/** Build one declared rollup in a transaction supplied by the host. */
export async function buildRollup(model, request, host) {
  const start = performance.now();
  requireModel(model);
  fields(request, ['rollup', 'budget'], ['shared', 'replaces']);
  fields(request.budget, ['max_rows', 'timeout_ms']);
  const { max_rows, timeout_ms } = request.budget;
  check(positive(max_rows) && positive(timeout_ms));
  check(max_rows <= 10_000_000 && timeout_ms <= 3_600_000, 'LIMIT_EXCEEDED');
  const { rollup: name, shared = false, replaces = [] } = request;
  check(typeof name === 'string' && Object.hasOwn(model.rollups ?? {}, name) && typeof shared === 'boolean');
  const retired = receiptsOf(model, replaces);
  check(retired.every(receipt => receipt.rollup === name));
  const rollup = model.rollups[name];
  const plan = freeze({ dataset: model.dataset, version: model.version, rollup: name, shared,
    metrics: [...rollup.metrics], group_by: [...rollup.dimensions], filters: [], budget: { max_rows, timeout_ms } });
  const cells = cellsOf(model, rollup);
  let transaction;
  let reuse;
  const result = await executePlan({
    start, plan, host, operation: 'build', catalog: model,
    authorize(_, grant) {
      const access = authorizeDataset(model, plan, grant);
      check(typeof grant.transaction === 'function', 'ACCESS_DENIED');
      transaction = grant.transaction.bind(grant);
      try { reuse = reuseOf(grant); } catch { throw new AnalysisError('ACCESS_DENIED'); }
      return access;
    },
    async compute(access, read, signal, _stopped, lifecycle) {
      const id = identity(model, name, access, reuse, shared);
      const relation = relationOf(id);
      let count;
      let committing = false;
      try {
        count = await transaction(async execute => {
          const run = async ({ sql, bindings = [] }) => {
            signal.throwIfAborted();
            const rows = await execute(sql, bindings, signal);
            signal.throwIfAborted();
            return rows;
          };
          validateIntegrity((await run(integrityQuery(model, access)))?.[0]);
          // The row cap bounds storage. One extra row reveals an oversized build.
          const { sql, bindings } = cellQuery(model, access, rollup.dimensions, cells);
          await run({ sql: `CREATE OR REPLACE TABLE ${relation} AS ${sql}\nLIMIT ${max_rows + 1}`, bindings });
          const total = (await run({ sql: `SELECT count(*) AS total FROM ${relation}` }))?.[0]?.total;
          check(typeof total === 'bigint', 'INVALID_RESULT');
          check(total <= BigInt(max_rows), 'LIMIT_EXCEEDED');
          for (const old of retired) {
            if (old.id !== id) await run({ sql: `DROP TABLE IF EXISTS ${relationOf(old.id)}` });
          }
          // The callback has finished its statements. The host commits next.
          committing = true;
          lifecycle.beginCommit();
          return total;
        }, signal);
      } catch (error) {
        // An abort during the statements wins. A failed COMMIT keeps its own
        // error even if the deadline passed while it ran.
        if (!committing) signal.throwIfAborted();
        throw error;
      }
      lifecycle.markCommitted();
      return { receipt: freeze({ rollup: name, version: rollup.version, id, rows: Number(count), shared }) };
    },
  });
  return result.receipt;
}
