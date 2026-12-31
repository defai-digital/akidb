// Licensed under the Apache License, Version 2.0.

import { check } from './contract.mjs';
import { compiledMetric, isCounter } from './metrics.mjs';

// All identifiers, data types and operators originate in the validated model
// and plan. Predicates use positional bindings, including host row policy.
const q = key => '"' + key + '"';
const binary = type => type === 'VARCHAR' ? ' COLLATE "binary"' : '';
const terms = list => list.length ? list.join('\n    AND ') : 'true';
const column = (alias, key) => alias + '.' + q(key);
const operators = { eq: '=', neq: '<>', lt: '<', lte: '<=', gt: '>', gte: '>=' };
const unique = (relation, keys, where = '') =>
  `NOT EXISTS (SELECT 1 FROM ${relation} ${where} GROUP BY ${keys} HAVING count(*) > 1)`;
const asText = (expression, type) => type === 'TIMESTAMP'
  ? `strftime(${expression}, '%Y-%m-%dT%H:%M:%S.%fZ')` : `(${expression})::VARCHAR`;

function predicate(filter, expression, type, bindings) {
  if (filter.op === 'is_null') return expression + ' IS NULL';
  if (filter.op === 'not_null') return expression + ' IS NOT NULL';
  bindings.push(filter.value);
  return `${expression}${binary(type)} ${operators[filter.op]} ?::${type}`;
}

// Check the shape even on an empty relation. Validate grain over the full
// authorized snapshot before applying any caller filter or reporting period.
// A part verified earlier for the same identified snapshot is not scanned again.
function sources(model, access, bindings, verified) {
  const ctes = [];
  const joins = [];
  const checks = [];
  const cardinality = [];
  function relation(alias, table, columns, constraints, trusted) {
    const projection = [];
    const types = [];
    const invalid = [];
    for (const [key, { type, nullable }] of Object.entries(columns)) {
      const field = q(key);
      types.push(`typeof(first(${field})) = '${type}'`);
      if (key === 'workspace_id') continue;
      projection.push(`${field}${binary(type)} AS ${field}`);
      if (!nullable) invalid.push(field + ' IS NULL');
      if (type === 'DATE' || type === 'TIMESTAMP') {
        invalid.push(`NOT isfinite(${field}) OR year(${field}) NOT BETWEEN 1 AND 9999`);
      }
    }
    // Only columns exported by the relation can satisfy the registered
    // schema. DuckDB also resolves an undeclared rowid on a bare table.
    const from = `(SELECT * FROM main.${q(table)})`;
    if (!trusted) checks.push(`(SELECT ${terms(types)} FROM ${from} WHERE false)`);
    bindings.push(access.workspace);
    const where = ['workspace_id COLLATE "binary" = ?::VARCHAR', ...constraints.map(c =>
      predicate(c, q(c.column), columns[c.column].type, bindings))];
    ctes.push(`${alias} AS ${trusted ? 'NOT ' : ''}MATERIALIZED (
  SELECT ${projection.join(', ')}
  FROM ${from}
  WHERE ${terms(where)}
)`);
    if (!trusted) checks.push(`NOT EXISTS (SELECT 1 FROM ${alias} WHERE ${invalid.join(' OR ')})`);
  }
  relation('facts', model.dataset, model.columns, access.constraints, verified.has('facts'));
  for (const [i, key] of access.relationships.entries()) {
    const r = model.relationships[key];
    const alias = 'lookup' + i;
    const trusted = verified.has('relationship ' + key);
    relation(alias, r.table, r.columns, [], trusted);
    if (!trusted) cardinality.push(unique(alias, q(r.target_key)));
    if (!trusted && r.cardinality === 'one_to_one') {
      cardinality.push(unique('facts', q(r.key), `WHERE ${q(r.key)} IS NOT NULL`));
    }
    joins.push(`LEFT JOIN ${alias} ON ${column('f', r.key)} = ${column(alias, r.target_key)}`);
  }
  const grain = verified.has('facts') ? 'true' : unique('facts', model.grain.slice(1).map(q).join(', '));
  ctes.push(`integrity AS (
  SELECT ${terms(checks)} AS valid_source,
         ${grain} AS valid_grain,
         ${terms(cardinality)} AS valid_relationships
)`);
  return { ctes, joins };
}

function dimension(d, access) {
  const alias = d.relationship ? 'lookup' + access.relationships.indexOf(d.relationship) : 'f';
  const value = column(alias, d.column);
  return d.bucket ? `date_trunc('${d.bucket}', ${value})::DATE` : value;
}

const merge = { count: 'sum', count_distinct: 'max', sum: 'sum', min: 'min', max: 'max' };

// Aggregate the facts once, or combine stored cells of a rollup. A distinct
// count reaches this path only when each output group is exactly one cell.
export function aggregateFacts(model, { fn, column: key, filter }, bindings) {
  const target = key ? q(key) : '*';
  const expression = fn === 'count_distinct' ? `count(DISTINCT ${target})` : `${fn}(${target})`;
  if (!filter) return expression;
  const condition = predicate(filter, q(filter.column), model.columns[filter.column].type, bindings);
  return `${expression} FILTER (WHERE ${condition})`;
}

function mergeCells(fn, cell) {
  const expression = `${merge[fn]}(${cell})`;
  return isCounter(fn) ? `coalesce(${expression}, 0)` : expression;
}

// Metric i reads its aggregates from the columns mi_0, mi_1 and so on.
const leavesOf = (model, plan) => plan.metrics.flatMap((name, i) =>
  compiledMetric(model, name).leaves.map((leaf, j) => ({ leaf, alias: `m${i}_${j}` })));

const projectKeys = (model, plan, dimensions) => ['level_id', ...plan.group_by.map((key, i) =>
  asText(dimensions[i], model.dimensions[key].type) + ' AS d' + i)];

function analyze(model, plan, bindings, dimensions, rollup) {
  const keys = dimensions.join(', ');
  const group = plan.grouping;
  const list = group === 'detail' ? keys : `${group}(${keys})`;
  const columns = [...dimensions, group === 'detail' ? '0::BIGINT AS level_id' :
    `grouping_id(${keys}) AS level_id`];
  const leaves = leavesOf(model, plan);
  for (const { leaf, alias } of leaves) {
    const expression = rollup ? mergeCells(leaf.fn, rollup.cell(leaf)) : aggregateFacts(model, leaf, bindings);
    columns.push(`(${expression})::VARCHAR AS ${alias}`);
  }
  return {
    answer: `SELECT ${columns.join(', ')} FROM population${list ? ' GROUP BY ' + list : ''}`,
    order: ['level_id', ...dimensions].map(k => k + ' ASC NULLS LAST').join(', '),
    projection: [...projectKeys(model, plan, dimensions), ...leaves.map(l => l.alias)], extra: '',
  };
}

const steps = { day: [1, 'DAY'], week: [7, 'DAY'], month: [1, 'MONTH'], quarter: [3, 'MONTH'], year: [1, 'YEAR'] };
const interval = (unit, count) => `INTERVAL ${steps[unit][0] * count} ${steps[unit][1]}`;

// Map each output bucket to the half-open range of whole buckets it reads.
function span(bucket, { window, offset }) {
  let end = 'bucket';
  if (offset) end = `(bucket - ${interval(offset.unit === 'year' ? 'year' : bucket, offset.count)})`;
  let start = end;
  if (window?.to_date) start = `date_trunc('${window.to_date}', ${end})`;
  if (window?.trailing) start = `${end} - ${interval(bucket, window.trailing - 1)}`;
  // Date arithmetic clamps 29 February. A common year has no such bucket.
  const exists = offset?.unit === 'year' && bucket === 'day' ? `day(${end}) = day(bucket)` : 'true';
  return `SELECT bucket, (${start})::DATE AS first, (${end} + ${interval(bucket, 1)})::DATE AS past,
         ${exists} AS present FROM buckets`;
}

// Reduce facts to one cell per bucket and group, then combine whole cells for
// every window. Distinct members stay separate so overlapping days count once.
function windowed(model, plan, access, bindings, dimensions, ctes, rollup) {
  const { key, bucket } = access.window;
  const time = dimensions[plan.group_by.indexOf(key)];
  const others = dimensions.filter(d => d !== time);
  const list = [...others, time].join(', ');
  const leaves = leavesOf(model, plan);
  const cells = new Map();
  const frames = new Map();
  for (const { leaf: { fn, column: target, filter, frame } } of leaves) {
    const id = JSON.stringify([fn, target, filter]);
    if (!cells.has(id)) cells.set(id, { fn, column: target, filter, name: 'p' + cells.size });
    const shape = JSON.stringify([frame.window, frame.offset]);
    if (!frames.has(shape)) frames.set(shape, { frame, name: 'w' + frames.size, cells: new Set() });
    frames.get(shape).cells.add(cells.get(id));
  }
  const additive = [...cells.values()].filter(cell => cell.fn !== 'count_distinct');
  const distinct = [...cells.values()].filter(cell => cell.fn === 'count_distinct');
  const reduced = additive.map(cell => ', ' + (rollup ? mergeCells(cell.fn, rollup.cell(cell))
    : aggregateFacts(model, cell, bindings)) + ' AS ' + cell.name);
  ctes.push(`cells AS MATERIALIZED (SELECT ${list}${reduced.join('')} FROM population GROUP BY ${list})`);
  for (const cell of distinct) {
    const where = [q(cell.column) + ' IS NOT NULL'];
    if (cell.filter) {
      where.push(predicate(cell.filter, q(cell.filter.column), model.columns[cell.filter.column].type, bindings));
    }
    ctes.push(`${cell.name}_members AS (SELECT DISTINCT ${list}, ${q(cell.column)} AS member
  FROM population WHERE ${terms(where)})`);
  }
  bindings.push(plan.period.start, plan.period.end_exclusive);
  ctes.push(`buckets AS (SELECT range::DATE AS bucket
  FROM range(?::TIMESTAMP, ?::TIMESTAMP, ${interval(bucket, 1)}))`);
  const groups = others.length ? `DISTINCT ${others.join(', ')} FROM cells` : '1 AS present';
  ctes.push(`combinations AS (SELECT ${groups})`);
  const joins = [];
  const match = source => terms([`${source}.bucket = b.bucket`,
    ...others.map(d => `${source}.${d} IS NOT DISTINCT FROM c.${d}`)]);
  for (const { frame, name, cells: used } of frames.values()) {
    const combine = (suffix, relation, expressions) => {
      const alias = name + suffix;
      ctes.push(`${alias} AS (SELECT s.bucket${others.map(d => ', r.' + d).join('')}, ${expressions.join(', ')}
  FROM ${name}_span s JOIN ${relation} r ON r.${time} >= s.first AND r.${time} < s.past
  WHERE s.present GROUP BY s.bucket${others.map(d => ', r.' + d).join('')})`);
      joins.push(`LEFT JOIN ${alias} ON ${match(alias)}`);
    };
    ctes.push(`${name}_span AS (${span(bucket, frame)})`);
    joins.push(`JOIN ${name}_span ON ${name}_span.bucket = b.bucket`);
    const sums = additive.filter(cell => used.has(cell));
    if (sums.length) {
      combine('_cells', 'cells', sums.map(cell => `${merge[cell.fn]}(r.${cell.name}) AS ${cell.name}`));
    }
    for (const cell of distinct.filter(c => used.has(c))) {
      combine('_' + cell.name, cell.name + '_members', [`count(DISTINCT r.member) AS ${cell.name}`]);
    }
  }
  const columns = leaves.map(({ leaf, alias }) => {
    const { name } = frames.get(JSON.stringify([leaf.frame.window, leaf.frame.offset]));
    const cell = cells.get(JSON.stringify([leaf.fn, leaf.column, leaf.filter]));
    const value = `${name}_${cell.fn === 'count_distinct' ? cell.name : 'cells'}.${cell.name}`;
    const known = isCounter(cell.fn) ? `CASE WHEN ${name}_span.present THEN coalesce(${value}, 0) END` : value;
    return `(${known})::VARCHAR AS ${alias}`;
  });
  return {
    answer: `SELECT 0::BIGINT AS level_id, b.bucket AS ${time}${others.map(d => `, c.${d} AS ${d}`).join('')},
    ${columns.join(', ')}
  FROM buckets b CROSS JOIN combinations c
  ${joins.join('\n  ')}`,
    order: dimensions.map(k => k + ' ASC NULLS LAST').join(', '),
    projection: [...projectKeys(model, plan, dimensions), ...leaves.map(l => l.alias)], extra: '',
  };
}

function profile(model, plan) {
  const { type } = model.dimensions[plan.field];
  const quartiles = ['VARCHAR', 'BOOLEAN'].includes(type) ? [] :
    [25, 50, 75].map(p => asText(`quantile_disc(__k0, 0.${p})`, type) + ' AS p' + p);
  const summary = ['count(*) AS population_size', 'count(*) - count(__k0) AS missing',
    'count(DISTINCT __k0) AS distinct_values', asText('min(__k0)', type) + ' AS minimum',
    asText('max(__k0)', type) + ' AS maximum', ...quartiles].join(', ');
  return {
    answer: 'SELECT __k0, count(*) AS frequency FROM population GROUP BY __k0',
    order: 'frequency DESC, __k0 ASC NULLS LAST',
    projection: [asText('__k0', type) + ' AS value', 'frequency', 'summary.*'],
    extra: ` CROSS JOIN (SELECT ${summary} FROM population) AS summary`,
  };
}

// A completed rollup was checked when it was built. Confirm that the stored
// relation is the one the host described before combining its cells.
function rollupSource(rollup) {
  const types = rollup.columns.map(({ name, type }) => `typeof(first(${name})) = '${type}'`);
  return `integrity AS (
  SELECT (SELECT ${terms(types)} FROM ${rollup.relation} WHERE false)
     AND (SELECT count(*) = ${rollup.rows} FROM ${rollup.relation}) AS valid_source,
         true AS valid_grain, true AS valid_relationships
)`;
}

/** Select the facts with typed keys for a rollup build. */
export function cellQuery(model, access, keys, leaves) {
  const bindings = [];
  const { ctes, joins } = sources(model, access, bindings, new Set(['facts', ...access.relationships
    .map(key => 'relationship ' + key)]));
  // A leading underscore cannot start a declared column, so a key never hides one.
  const names = keys.map((_, i) => '__k' + i);
  ctes.push(`population AS (
  SELECT ${[...keys.map((key, i) => dimension(model.dimensions[key], access) + ' AS ' + names[i]), 'f.*'].join(', ')}
  FROM facts f ${joins.join('\n  ')}
)`);
  const cells = leaves.map((leaf, i) => aggregateFacts(model, leaf, bindings) + ' AS v' + i);
  const sql = `WITH ${ctes.join(',\n')}
SELECT ${[...names.map((name, i) => name + ' AS k' + i), ...cells].join(', ')} FROM population GROUP BY ${names.join(', ')}`;
  return { sql, bindings };
}

/** Reject a malformed owner response before reporting what the checks found. */
export function validateIntegrity(row) {
  check([row?.valid_source, row?.valid_grain, row?.valid_relationships].every(v => typeof v === 'boolean'),
    'INVALID_RESULT');
  check(row.valid_source, 'INVALID_SOURCE');
  check(row.valid_grain, 'INVALID_GRAIN');
  check(row.valid_relationships, 'INVALID_RELATIONSHIP');
}

/** Validate all authorized rows for the given relationships without computing a result. */
export function integrityQuery(model, access) {
  const bindings = [];
  const { ctes } = sources(model, access, bindings, new Set());
  return { sql: `WITH ${ctes.join(',\n')}
SELECT * FROM integrity`, bindings };
}

// One owner read and one snapshot for integrity, summary and rows. The extra
// count and empty sentinel let the SDK reject a truncated owner response.
export function catalogQuery(model, plan, access, { verified = new Set(), rollup } = {}) {
  const bindings = [];
  const { ctes, joins } = rollup ? { ctes: [rollupSource(rollup)] } : sources(model, access, bindings, verified);
  const where = [];
  const keyOf = key => rollup ? rollup.key(key) : dimension(model.dimensions[key], access);
  if (plan.period) {
    const time = rollup ? rollup.time : column('f', model.time_field);
    const type = rollup ? rollup.timeType : model.columns[model.time_field].type;
    bindings.push(access.window?.lookback ?? plan.period.start, plan.period.end_exclusive);
    where.push(`${time} >= ?::${type} AND ${time} < ?::${type}`);
  }
  for (const filter of plan.filters) {
    where.push(predicate(filter, keyOf(filter.dimension), model.dimensions[filter.dimension].type, bindings));
  }
  const keys = plan.group_by ?? [plan.field];
  const dimensions = keys.map((_, i) => '__k' + i);
  const groupKeys = keys.map((key, i) => keyOf(key) + ' AS ' + dimensions[i]);
  ctes.push(`population AS (
  SELECT ${[...groupKeys, rollup ? 'r.*' : 'f.*'].join(', ')}
  FROM ${rollup ? rollup.relation + ' r' : `facts f ${joins.join('\n  ')}`}
  WHERE ${terms(where)}
)`);
  const { answer, order, projection, extra } = plan.field ? profile(model, plan)
    : access.window ? windowed(model, plan, access, bindings, dimensions, ctes, rollup)
      : analyze(model, plan, bindings, dimensions, rollup);
  const limit = plan.top_k ? access.maxGroups : plan.budget.max_rows;
  bindings.push(BigInt(limit + 1));
  const sql = `WITH ${ctes.join(',\n')}, answers AS (
  ${answer}
)
SELECT integrity.*, coalesce(output_rows, 0) AS output_rows, ${projection.join(', ')}
FROM integrity${extra}
LEFT JOIN (SELECT *, count(*) OVER () AS output_rows FROM answers) AS result ON true
ORDER BY ${order}
LIMIT ?::BIGINT`;
  return { sql, bindings };
}
