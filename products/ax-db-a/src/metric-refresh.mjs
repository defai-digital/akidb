// Licensed under the Apache License, Version 2.0.

import { createHash } from 'node:crypto';
import { check, identifier } from './contract.mjs';
import { authorizeDataset, catalogPlan, validLiteral } from './catalog.mjs';
import { compiledMetric, evaluate } from './metrics.mjs';
import { decimal8, metricColumn } from './analysis.mjs';
import { digest, openDatabase } from './refresh-store.mjs';
import {
  createMaterializationHandle, deadline, executeMaterialization, ingestFeed, timestamp, uint,
} from './refresh.mjs';

const invalid = 'INVALID_SOURCE';
const application = 0x414b4d32; // AKM2
const format = 1;
const decimalType = /^DECIMAL\(([1-9]\d?),([1-9]\d?|0)\)$/;
const supported = ['count', 'sum', 'avg', 'ratio_of_sums'];

const schema = `
  CREATE TABLE origin (nonce TEXT PRIMARY KEY) STRICT, WITHOUT ROWID;
  CREATE TABLE manifest (
    slot INTEGER PRIMARY KEY CHECK (slot = 1),
    scope TEXT NOT NULL, snapshot_id TEXT NOT NULL, observed_at TEXT NOT NULL,
    cutoff_revision INTEGER NOT NULL, position INTEGER NOT NULL, proof TEXT NOT NULL
  ) STRICT;
  CREATE TABLE seen (
    item TEXT NOT NULL, rev INTEGER NOT NULL, digest TEXT NOT NULL,
    PRIMARY KEY (item, rev)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE latest (
    item TEXT PRIMARY KEY, rev INTEGER NOT NULL, contribution TEXT
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE cells (
    bucket TEXT PRIMARY KEY, row_count INTEGER NOT NULL CHECK (row_count > 0), data TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
  PRAGMA application_id = ${application};
  PRAGMA user_version = ${format};
`;

function big(db, sql) {
  const statement = db.prepare(sql);
  statement.setReadBigInts(true);
  return statement;
}

function metricStatements(db) {
  const head = big(db, 'SELECT * FROM manifest WHERE slot=1');
  const publish = db.prepare('INSERT OR REPLACE INTO manifest VALUES (1,?,?,?,?,?,?)');
  const already = db.prepare('SELECT digest FROM seen WHERE item=? AND rev=?');
  const remember = db.prepare('INSERT INTO seen VALUES (?,?,?)');
  const latest = big(db, 'SELECT rev, contribution FROM latest WHERE item=?');
  const replace = db.prepare('INSERT OR REPLACE INTO latest VALUES (?,?,?)');
  const getCell = big(db, 'SELECT row_count, data FROM cells WHERE bucket=?');
  const putCell = db.prepare('INSERT OR REPLACE INTO cells VALUES (?,?,?)');
  const dropCell = db.prepare('DELETE FROM cells WHERE bucket=?');
  const allCells = big(db, 'SELECT bucket, row_count, data FROM cells ORDER BY bucket');

  function mutate(bucket, deltas, direction) {
    const current = getCell.get(bucket);
    if (direction > 0) {
      if (!current) {
        putCell.run(bucket, 1n, JSON.stringify(deltas.map(String)));
        return;
      }
      const previous = JSON.parse(current.data);
      check(previous.length === deltas.length, 'INVALID_RESULT');
      const next = previous.map((value, i) => BigInt(value) + deltas[i]);
      putCell.run(bucket, current.row_count + 1n, JSON.stringify(next.map(String)));
      return;
    }
    check(current, 'INVALID_RESULT');
    const previous = JSON.parse(current.data);
    check(previous.length === deltas.length, 'INVALID_RESULT');
    const next = previous.map((value, i) => BigInt(value) - deltas[i]);
    const rows = current.row_count - 1n;
    if (rows === 0n) {
      check(next.every(value => value === 0n), 'INVALID_RESULT');
      dropCell.run(bucket);
    } else {
      check(rows > 0n, 'INVALID_RESULT');
      putCell.run(bucket, rows, JSON.stringify(next.map(String)));
    }
  }

  return {
    begin(write) { db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN'); },
    commit() { db.exec('COMMIT'); },
    rollback() {
      if (db.isTransaction) db.exec('ROLLBACK');
    },
    close() { db.close(); },
    clear() { db.exec('DELETE FROM cells; DELETE FROM latest; DELETE FROM seen; DELETE FROM manifest'); },
    stageChanges() { db.exec('SAVEPOINT changes'); },
    discardChanges() { db.exec('ROLLBACK TO changes; RELEASE changes'); },
    preserveHistory() { db.exec('CREATE TEMP TABLE published AS SELECT * FROM seen'); },
    verifyHistory() {
      const mismatch = db.prepare(`
        SELECT seen.digest IS NULL AS missing
        FROM published LEFT JOIN seen USING (item, rev)
        WHERE published.digest IS NOT seen.digest LIMIT 1
      `).get();
      db.exec('DROP TABLE temp.published');
      check(!mismatch, mismatch?.missing ? 'INCOMPLETE_SOURCE' : 'CONFLICTING_REVISION');
    },
    head() { return head.get(); },
    publish(scope, snapshot, proof) {
      publish.run(scope, snapshot.id, snapshot.observed_at, snapshot.cutoff_revision, snapshot.position, proof);
    },
    apply(key, rev, fingerprint, contribution) {
      const previous = already.get(key, rev);
      if (previous) {
        check(previous.digest === fingerprint, 'CONFLICTING_REVISION');
        return;
      }
      remember.run(key, rev, fingerprint);
      const prior = latest.get(key);
      if (prior && rev < prior.rev) return;
      if (prior?.contribution) {
        const { buckets, values } = JSON.parse(prior.contribution);
        const deltas = values.map(value => BigInt(value));
        for (const bucket of buckets) mutate(bucket, deltas, -1);
      }
      if (contribution) {
        const deltas = contribution.values.map(value => BigInt(value));
        for (const bucket of contribution.buckets) mutate(bucket, deltas, 1);
      }
      replace.run(key, rev, contribution && JSON.stringify(contribution));
    },
    groups(plan, scope, snapshot, maxBytes, access) {
      const groups = new Map();
      const proof = createHash('sha256');
      proof.update(JSON.stringify([scope, snapshot.id, snapshot.observed_at,
        String(snapshot.cutoff_revision), String(snapshot.position)]));
      let bytes = 0;
      const limit = plan.top_k ? (access?.maxGroups ?? 10_000) : plan.budget.max_rows;
      for (const { bucket, row_count: rows, data } of allCells.iterate()) {
        proof.update(JSON.stringify([bucket, String(rows), String(data)]));
        if (maxBytes === undefined) continue;
        // With top_k, analyze() limits only the returned rows by bytes, so
        // the stored cells count against the group limit alone.
        if (!plan.top_k) bytes += Buffer.byteLength(bucket) + Buffer.byteLength(String(data));
        check(groups.size < limit && bytes <= maxBytes, 'LIMIT_EXCEEDED');
        const record = JSON.parse(bucket);
        const level = plan.grouping !== 'detail' ? Number(record.grouping_id) : 0;
        const parsed = JSON.parse(data);
        check(Array.isArray(parsed) && parsed.length % 2 === 0 &&
          parsed.every(value => typeof value === 'string' && /^-?(0|[1-9]\d*)$/.test(value)),
          'INVALID_RESULT');
        groups.set(bucket, { record, level, rows, values: parsed.map(value => BigInt(value)) });
      }
      return { groups, proof: proof.digest('hex') };
    },
  };
}

function openMetricStore(filename, maxBytes) {
  return openDatabase(filename, maxBytes, {
    applicationId: application, formatVersion: format, storeSchema: schema, build: metricStatements,
  });
}

function decimalScale(type) {
  return Number(decimalType.exec(type)[2]);
}

function formatScaled(unscaled, scale) {
  const negative = unscaled < 0n;
  const magnitude = negative ? -unscaled : unscaled;
  const base = 10n ** BigInt(scale);
  const whole = magnitude / base;
  const fraction = magnitude % base;
  let text = String(whole);
  if (scale > 0) text += '.' + String(fraction).padStart(scale, '0');
  if (negative && magnitude !== 0n) text = '-' + text;
  return text;
}

function decimalUnscaled(text, scale) {
  const negative = text.startsWith('-');
  const body = negative ? text.slice(1) : text;
  const point = body.indexOf('.');
  const whole = point < 0 ? body : body.slice(0, point);
  const fraction = point < 0 ? '' : body.slice(point + 1);
  const scaled = BigInt(whole) * 10n ** BigInt(scale) +
    BigInt((fraction + '0'.repeat(scale)).slice(0, scale) || '0');
  return negative ? -scaled : scaled;
}

function canonicalDecimal(type, text) {
  const [, precisionText, scaleText] = decimalType.exec(type);
  const precision = Number(precisionText);
  const scale = Number(scaleText);
  const match = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?$/.exec(text);
  check(match && (match[2] === '0' ? 0 : match[2].length) <= precision - scale &&
    (match[3]?.length ?? 0) <= scale, invalid);
  const magnitude = BigInt(match[2]) * 10n ** BigInt(scale) +
    BigInt((match[3] ?? '').padEnd(scale, '0') || '0');
  return formatScaled(match[1] === '-' ? -magnitude : magnitude, scale);
}

function canonicalColumnValue(type, raw, nullable) {
  if (raw === null) {
    check(nullable, invalid);
    return null;
  }
  if (type === 'VARCHAR') {
    check(validLiteral('VARCHAR', raw), invalid);
    return raw;
  }
  if (type === 'BOOLEAN') {
    if (typeof raw === 'boolean') return raw ? 'true' : 'false';
    check(raw === 'true' || raw === 'false', invalid);
    return raw;
  }
  if (type === 'DATE') {
    check(typeof raw === 'string' && validLiteral('DATE', raw), invalid);
    return raw;
  }
  if (type === 'TIMESTAMP') {
    check(typeof raw === 'string', invalid);
    return timestamp(raw) + 'Z';
  }
  if (type === 'INTEGER' || type === 'BIGINT') {
    let text;
    if (typeof raw === 'string') text = raw;
    else if (typeof raw === 'bigint') text = String(raw);
    else if (typeof raw === 'number' && Number.isSafeInteger(raw)) text = String(raw);
    else check(false, invalid);
    check(validLiteral(type, text), invalid);
    return text === '-0' ? '0' : text;
  }
  if (decimalType.test(type)) {
    let text;
    if (typeof raw === 'string') text = raw;
    else if (typeof raw === 'bigint') text = String(raw);
    else if (typeof raw === 'number' && Number.isFinite(raw)) text = String(raw);
    else check(false, invalid);
    check(validLiteral(type, text), invalid);
    return canonicalDecimal(type, text);
  }
  check(false, invalid);
}

function preparePredicate(type, predicate) {
  if (predicate.op === 'is_null' || predicate.op === 'not_null') return Object.freeze({ op: predicate.op });
  return Object.freeze({ op: predicate.op, value: canonicalColumnValue(type, predicate.value, false) });
}

function compareTyped(type, a, b) {
  if (type === 'VARCHAR') return Buffer.compare(Buffer.from(a), Buffer.from(b));
  if (type === 'BOOLEAN') return a === b ? 0 : a === 'false' ? -1 : 1;
  if (type === 'INTEGER' || type === 'BIGINT') {
    const x = BigInt(a);
    const y = BigInt(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (decimalType.test(type)) {
    const scale = decimalScale(type);
    const x = decimalUnscaled(a, scale);
    const y = decimalUnscaled(b, scale);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function matches(type, predicate, value) {
  if (predicate.op === 'is_null') return value === null;
  if (predicate.op === 'not_null') return value !== null;
  if (value === null) return false;
  const comparison = compareTyped(type, value, predicate.value);
  switch (predicate.op) {
    case 'eq': return comparison === 0;
    case 'neq': return comparison !== 0;
    case 'lt': return comparison < 0;
    case 'lte': return comparison <= 0;
    case 'gt': return comparison > 0;
    case 'gte': return comparison >= 0;
    default: return false;
  }
}

const leafId = leaf => JSON.stringify([leaf.fn, leaf.column ?? null, leaf.filter ?? null]);

function prepareMetric(model, request) {
  const { plan, publicPlan } = catalogPlan(model, request, false);
  for (const name of plan.metrics) {
    check(supported.includes(model.metrics[name].aggregation));
    const compiled = compiledMetric(model, name);
    check(!compiled.windowed && !compiled.shifted &&
      compiled.leaves.every(leaf => (leaf.fn === 'count' || leaf.fn === 'sum') &&
        !leaf.frame.window && !leaf.frame.offset));
  }
  const dimensionKeys = [...new Set([...plan.group_by, ...plan.filters.map(f => f.dimension)])];
  for (const key of dimensionKeys) {
    const dimension = model.dimensions[key];
    check(dimension && !dimension.relationship &&
      (dimension.bucket === undefined || ['day', 'month'].includes(dimension.bucket)));
  }

  const uniqueLeaves = [];
  const positions = new Map();
  const metrics = plan.metrics.map(name => {
    const compiled = compiledMetric(model, name);
    const map = compiled.leaves.map(leaf => {
      const id = leafId(leaf);
      let index = positions.get(id);
      if (index === undefined) {
        index = uniqueLeaves.length;
        positions.set(id, index);
        uniqueLeaves.push(leaf);
      }
      return index;
    });
    return { name, compiled, map };
  });
  const leaves = uniqueLeaves.map(leaf => ({
    fn: leaf.fn,
    column: leaf.column ?? null,
    type: leaf.column ? model.columns[leaf.column].type : null,
    filter: leaf.filter ? {
      column: leaf.filter.column,
      type: model.columns[leaf.filter.column].type,
      predicate: preparePredicate(model.columns[leaf.filter.column].type, leaf.filter),
    } : null,
  }));

  const baseColumns = [...model.grain];
  const included = new Set(baseColumns);
  const addColumn = key => {
    if (!included.has(key)) {
      included.add(key);
      baseColumns.push(key);
    }
  };
  for (const key of plan.group_by) addColumn(model.dimensions[key].column);
  for (const filter of plan.filters) addColumn(model.dimensions[filter.dimension].column);
  if (plan.period) addColumn(model.time_field);
  for (const leaf of uniqueLeaves) {
    if (leaf.column) addColumn(leaf.column);
    if (leaf.filter) addColumn(leaf.filter.column);
  }

  const dimMap = new Map();
  for (const key of dimensionKeys) {
    const dimension = model.dimensions[key];
    dimMap.set(key, {
      key, column: dimension.column, type: dimension.type,
      columnType: model.columns[dimension.column].type, bucket: dimension.bucket ?? null,
    });
  }
  const filters = plan.filters.map(filter => {
    const dimension = model.dimensions[filter.dimension];
    return { dimension: filter.dimension, type: dimension.type,
      predicate: preparePredicate(dimension.type, filter) };
  });
  return { plan, publicPlan, metrics, leaves, baseColumns, dimMap, filters };
}

function grantFor(model, layout, plan, grant) {
  const denied = 'ACCESS_DENIED';
  check(grant && identifier(grant.source_id) && identifier(grant.principal_id) &&
    identifier(grant.policy_version), denied);
  const read = typeof grant.readSnapshot === 'function' ? grant.readSnapshot : null;
  const permitted = authorizeDataset(model, plan, {
    dataset: grant.dataset, workspace_id: grant.workspace_id, metrics: grant.metrics,
    dimensions: grant.dimensions, budget: grant.budget, snapshot: grant.snapshot,
    constraints: grant.constraints, read,
  });
  check(uint(grant.snapshot.cutoff_revision) && uint(grant.snapshot.position) &&
    (grant.readChanges == null || typeof grant.readChanges === 'function'), invalid);

  const constraints = permitted.constraints.map(constraint => {
    const type = model.columns[constraint.column].type;
    return { column: constraint.column, type, predicate: preparePredicate(type, constraint) };
  });
  const stateColumns = [...layout.baseColumns];
  const included = new Set(stateColumns);
  for (const constraint of constraints) {
    if (!included.has(constraint.column)) {
      included.add(constraint.column);
      stateColumns.push(constraint.column);
    }
  }
  const { budget, ...semantics } = plan;
  const scope = digest([2, model, semantics, permitted.constraints, grant.source_id,
    permitted.workspace, grant.principal_id, grant.policy_version]);
  const snapshot = Object.freeze({
    id: permitted.source.snapshot_id, observed_at: permitted.source.observed_at,
    cutoff_revision: grant.snapshot.cutoff_revision, position: grant.snapshot.position,
  });
  return {
    ...permitted,
    scope, snapshot, sourceId: grant.source_id, stateColumns, constraints,
    readSnapshot: read.bind(grant), readChanges: grant.readChanges?.bind(grant),
  };
}

function dimensionValue(model, dimension, values) {
  const raw = values.get(dimension.column);
  if (raw === null) return null;
  if (!dimension.bucket) return raw;
  if (dimension.bucket === 'day') return dimension.columnType === 'TIMESTAMP' ? raw.slice(0, 10) : raw;
  return raw.slice(0, 7) + '-01';
}

function applyMetric(store, model, plan, layout, access, event) {
  check(event && event.workspace_id === access.workspace, invalid);
  const { revision } = event;
  check(uint(revision) && revision <= access.snapshot.cutoff_revision, invalid);
  const grainSet = new Set(model.grain);
  const values = new Map();
  if (event.deleted === true) {
    for (const key of Object.keys(model.columns)) {
      if (!grainSet.has(key)) check(!Object.hasOwn(event, key), invalid);
    }
    for (const column of model.grain) {
      check(Object.hasOwn(event, column), invalid);
      const definition = model.columns[column];
      values.set(column, canonicalColumnValue(definition.type, event[column], false));
    }
    check(values.get('workspace_id') === access.workspace, invalid);
    store.apply(digest(model.grain.map(key => values.get(key))), revision, digest(null), null);
    return;
  }
  check(!Object.hasOwn(event, 'deleted') || event.deleted === false, invalid);
  const required = new Set(access.stateColumns);
  const stateParts = [];
  for (const column of Object.keys(model.columns)) {
    if (!required.has(column) && !Object.hasOwn(event, column)) continue;
    check(Object.hasOwn(event, column), invalid);
    const definition = model.columns[column];
    const canonical = canonicalColumnValue(definition.type, event[column], definition.nullable);
    values.set(column, canonical);
    stateParts.push([column, canonical]);
  }
  check(values.get('workspace_id') === access.workspace, invalid);

  const dimensions = new Map();
  const dimensionOf = key => {
    if (!dimensions.has(key)) {
      dimensions.set(key, dimensionValue(model, layout.dimMap.get(key), values));
    }
    return dimensions.get(key);
  };
  let eligible = access.constraints.every(constraint =>
    matches(constraint.type, constraint.predicate, values.get(constraint.column)));
  if (eligible) {
    eligible = layout.filters.every(filter =>
      matches(filter.type, filter.predicate, dimensionOf(filter.dimension)));
  }
  if (eligible && plan.period) {
    const time = values.get(model.time_field);
    if (time === null) {
      eligible = false;
    } else {
      const type = model.columns[model.time_field].type;
      const day = type === 'TIMESTAMP' ? time.slice(0, 10) : time;
      eligible = day >= plan.period.start && day < plan.period.end_exclusive;
    }
  }

  let contribution = null;
  if (eligible) {
    const deltas = [];
    for (const leaf of layout.leaves) {
      let n = 0n;
      let s = 0n;
      const passes = !leaf.filter ||
        matches(leaf.filter.type, leaf.filter.predicate, values.get(leaf.filter.column));
      if (passes) {
        if (leaf.fn === 'count') {
          if (!leaf.column || values.get(leaf.column) !== null) n = 1n;
        } else {
          const value = values.get(leaf.column);
          if (value !== null) {
            n = 1n;
            s = decimalType.test(leaf.type)
              ? decimalUnscaled(value, decimalScale(leaf.type))
              : BigInt(value);
          }
        }
      }
      deltas.push(String(n), String(s));
    }
    const dims = plan.group_by.map(key => dimensionOf(key));
    const buckets = [];
    const record = (selected, grouping) => {
      const row = {};
      plan.group_by.forEach((key, i) => { row[key] = selected[i]; });
      if (grouping !== undefined) row.grouping_id = String(grouping);
      return JSON.stringify(row);
    };
    const count = plan.group_by.length;
    if (plan.grouping === 'detail') {
      buckets.push(record(dims));
    } else if (plan.grouping === 'rollup') {
      for (let dropped = 0; dropped <= count; dropped++) {
        buckets.push(record(dims.map((value, i) => i < count - dropped ? value : null),
          (1 << dropped) - 1));
      }
    } else {
      for (let mask = 0; mask < (1 << count); mask++) {
        buckets.push(record(dims.map((value, i) =>
          (mask & (1 << (count - 1 - i))) ? null : value), mask));
      }
    }
    contribution = { buckets, values: deltas };
  }
  const key = digest(model.grain.map(column => values.get(column)));
  store.apply(key, revision, digest(stateParts), contribution);
}

function ingestMetric(store, model, layout, access, feed, from, limit, control) {
  return ingestFeed({
    feed, target: access.snapshot, sourceId: access.sourceId, workspace: access.workspace,
    version: model.version, from, limit, control,
    apply: event => applyMetric(store, model, layout.plan, layout, access, event),
  });
}

function aggregate(model, leaf, group, index) {
  const n = group.values[2 * index] ?? 0n;
  const sum = group.values[2 * index + 1] ?? 0n;
  if (leaf.fn === 'count') {
    check(n >= 0n && n <= 9223372036854775807n, 'INVALID_RESULT');
    return { value: String(n), rank: [n, 1n] };
  }
  if (n === 0n) return { value: null, rank: null };
  if (decimalType.test(leaf.type)) {
    const scale = decimalScale(leaf.type);
    const value = formatScaled(sum, scale);
    check(validLiteral(`DECIMAL(38,${scale})`, value), 'INVALID_RESULT');
    return { value, rank: [sum, 10n ** BigInt(scale)] };
  }
  check(BigInt.asIntN(128, sum) === sum, 'INVALID_RESULT');
  return { value: String(sum), rank: [sum, 1n] };
}

function measure(model, metric, layout, group) {
  const values = metric.map.map(index => aggregate(model, layout.leaves[index], group, index));
  if (!metric.compiled.fraction) return values[0];
  if (metric.compiled.base.aggregation === 'avg') {
    const count = values[1].rank;
    check((count[0] === 0n) === (values[0].rank === null), 'INVALID_RESULT');
  }
  const rank = evaluate(metric.compiled.node, values.map(value => value.rank));
  return { value: rank && decimal8(rank), rank };
}

function descending({ rank: a }, { rank: b }) {
  if (!a || !b) return Number(!a) - Number(!b);
  const difference = a[0] * b[1] - b[0] * a[1];
  return difference > 0n ? -1 : difference < 0n ? 1 : 0;
}

function compareDimension(type, a, b) {
  return compareTyped(type, a, b);
}

function finalizeMetric(model, layout, plan, groups) {
  const entries = Array.from(groups.values());
  if (!entries.length && (plan.grouping !== 'detail' || !plan.group_by.length)) {
    const record = Object.fromEntries(plan.group_by.map(key => [key, null]));
    const count = plan.group_by.length;
    const level = plan.grouping !== 'detail' ? (1 << count) - 1 : 0;
    if (plan.grouping !== 'detail') record.grouping_id = String(level);
    entries.push({ record, level, rows: 0n, values: layout.leaves.flatMap(() => [0n, 0n]) });
  }
  const keys = plan.group_by;
  const metadata = keys.map(key => layout.dimMap.get(key));
  entries.sort((a, b) => {
    if (a.level !== b.level) return a.level - b.level;
    for (let i = 0; i < keys.length; i++) {
      const x = a.record[keys[i]];
      const y = b.record[keys[i]];
      if (x === y) continue;
      if (x === null) return 1;
      if (y === null) return -1;
      const comparison = compareDimension(metadata[i].type, x, y);
      if (comparison) return comparison;
    }
    return 0;
  });
  const answers = entries.map(group => {
    const row = {};
    for (const key of keys) row[key] = group.record[key];
    if (plan.grouping !== 'detail') row.grouping_id = String(group.level);
    let topRank;
    for (const metric of layout.metrics) {
      const answer = measure(model, metric, layout, group);
      row[metric.name] = answer.value;
      if (plan.top_k?.metric === metric.name) topRank = answer.rank;
    }
    return { row, rank: topRank };
  });
  const selected = plan.top_k
    ? answers.toSorted(descending).slice(0, plan.top_k.limit)
    : answers;
  return { rows: selected.map(item => item.row), groups_evaluated: answers.length };
}

function schemaFor(model, plan) {
  const totals = plan.grouping !== 'detail';
  const dimensions = plan.group_by.map(name => {
    const { version, type, nullable, unit, bucket } = model.dimensions[name];
    return { name, version, type, nullable: nullable || totals,
      ...(unit && { unit }), ...(bucket && { bucket, timezone: 'UTC' }) };
  });
  const metrics = plan.metrics.map(name => metricColumn(model, name));
  const levels = totals ? [{ name: 'grouping_id', type: 'BIGINT', nullable: false }] : [];
  return [...dimensions, ...levels, ...metrics];
}

function report(model, layout, plan, publicPlan, access, groups, method, verified = false) {
  const { rows, groups_evaluated } = finalizeMetric(model, layout, plan, groups);
  const result = {
    plan: publicPlan, method, ...(verified ? { verified: true } : {}),
    source: access.source, position: String(access.snapshot.position),
    metric_versions: Object.fromEntries(plan.metrics.map(name =>
      [name, model.metrics[name].version])),
    exact: true, schema: schemaFor(model, plan),
    warnings: [...access.warnings, ...(rows.length ? [] : ['EMPTY_POPULATION'])],
    groups_evaluated, rows,
  };
  check(Buffer.byteLength(JSON.stringify(result)) <= access.maxBytes, 'LIMIT_EXCEEDED');
  return result;
}

/**
 * Open private derived state for one exact additive metric request over a
 * registered dataset. Only fact-table dimensions and additive metrics qualify.
 */
export async function openMetricMaterialization({
  filename, model, request, authorize, max_storage_bytes = 64 * 1024 * 1024,
  max_events = 1_000_000, verify_every = 0,
}) {
  const layout = prepareMetric(model, request);
  check(typeof authorize === 'function', 'ACCESS_DENIED');
  check(Number.isSafeInteger(max_events) && max_events > 0);
  check(Number.isSafeInteger(verify_every) && verify_every >= 0);
  const store = await openMetricStore(filename, max_storage_bytes);
  const hooks = {
    grant: (plan, grant) => grantFor(model, layout, plan, grant),
    ingest: (currentStore, plan, access, feed, from, limit, control) =>
      ingestMetric(currentStore, model, layout, access, feed, from, limit, control),
    finalized: (plan, groups) => finalizeMetric(model, layout, plan, groups).rows,
    report: (plan, access, groups, method, verified) =>
      report(model, layout, plan, layout.publicPlan, access, groups, method, verified),
  };
  return createMaterializationHandle({
    store, plan: layout.plan, authorize, maxEvents: max_events, verifyEvery: verify_every,
    execute: (currentStore, plan, auth, operation, me, ve, vc, control) =>
      executeMaterialization(currentStore, plan, auth, operation, me, ve, vc, control, hooks),
  });
}
