// Licensed under the Apache License, Version 2.0.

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
function sources(model, access, bindings) {
  const verified = access.snapshotVerified === true;
  const ctes = [];
  const joins = [];
  const checks = [];
  const cardinality = [];
  function relation(alias, table, columns, constraints) {
    const projection = [];
    const types = [];
    const invalid = [];
    for (const [key, { type, nullable }] of Object.entries(columns)) {
      const field = q(key);
      if (!verified) types.push(`typeof(first(${field})) = '${type}'`);
      if (key === 'workspace_id') continue;
      projection.push(`${field}${binary(type)} AS ${field}`);
      if (!verified) {
        if (!nullable) invalid.push(field + ' IS NULL');
        if (type === 'DATE' || type === 'TIMESTAMP') {
          invalid.push(`NOT isfinite(${field}) OR year(${field}) NOT BETWEEN 1 AND 9999`);
        }
      }
    }
    // Only columns exported by the relation can satisfy the registered
    // schema. DuckDB also resolves an undeclared rowid on a bare table.
    const from = `(SELECT * FROM main.${q(table)})`;
    if (!verified) checks.push(`(SELECT ${terms(types)} FROM ${from} WHERE false)`);
    bindings.push(access.workspace);
    const where = ['workspace_id COLLATE "binary" = ?::VARCHAR', ...constraints.map(c =>
      predicate(c, q(c.column), columns[c.column].type, bindings))];
    ctes.push(`${alias} AS ${verified ? 'NOT MATERIALIZED' : 'MATERIALIZED'} (
  SELECT ${projection.join(', ')}
  FROM ${from}
  WHERE ${terms(where)}
)`);
    if (!verified) checks.push(`NOT EXISTS (SELECT 1 FROM ${alias} WHERE ${invalid.join(' OR ')})`);
  }
  relation('facts', model.dataset, model.columns, access.constraints);
  for (const [i, key] of access.relationships.entries()) {
    const r = model.relationships[key];
    const alias = 'lookup' + i;
    relation(alias, r.table, r.columns, []);
    if (!verified) {
      cardinality.push(unique(alias, q(r.target_key)));
      if (r.cardinality === 'one_to_one') {
        cardinality.push(unique('facts', q(r.key), `WHERE ${q(r.key)} IS NOT NULL`));
      }
    }
    joins.push(`LEFT JOIN ${alias} ON ${column('f', r.key)} = ${column(alias, r.target_key)}`);
  }
  const grain = verified ? 'true' : unique('facts', model.grain.slice(1).map(q).join(', '));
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

function metricExpressions(model, metric, bindings) {
  const { aggregation, filter, column, numerator, denominator } = metric;
  function aggregate(expression) {
    if (!filter) return expression;
    const condition = predicate(filter, q(filter.column), model.columns[filter.column].type, bindings);
    return `${expression} FILTER (WHERE ${condition})`;
  }
  if (aggregation === 'count') return [aggregate('count(*)')];
  if (aggregation === 'count_distinct') return [aggregate(`count(DISTINCT ${q(column)})`)];
  if (aggregation === 'ratio_of_sums') {
    return [aggregate(`sum(${q(numerator)})`), aggregate(`sum(${q(denominator)})`)];
  }
  if (aggregation === 'avg') return [aggregate(`sum(${q(column)})`), aggregate(`count(${q(column)})`)];
  return [aggregate(`${aggregation}(${q(column)})`)];
}

function analyze(model, plan, bindings, dimensions) {
  const keys = dimensions.join(', ');
  const group = plan.grouping;
  const list = group === 'detail' ? keys : `${group}(${keys})`;
  const columns = [...dimensions, group === 'detail' ? '0::BIGINT AS level_id' :
    `grouping_id(${keys}) AS level_id`];
  const projection = ['level_id', ...plan.group_by.map((key, i) =>
    asText(dimensions[i], model.dimensions[key].type) + ' AS d' + i)];
  for (const [i, name] of plan.metrics.entries()) {
    const expressions = metricExpressions(model, model.metrics[name], bindings);
    for (const [j, expression] of expressions.entries()) {
      const alias = `m${i}_${j}`;
      columns.push(`(${expression})::VARCHAR AS ${alias}`);
      projection.push(alias);
    }
  }
  return {
    answer: `SELECT ${columns.join(', ')} FROM population${list ? ' GROUP BY ' + list : ''}`,
    order: ['level_id', ...dimensions].map(k => k + ' ASC NULLS LAST').join(', '),
    projection, extra: '',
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

// One owner read and one snapshot for integrity, summary and rows. The extra
// count and empty sentinel let the SDK reject a truncated owner response.
export function catalogQuery(model, plan, access) {
  const bindings = [];
  const { ctes, joins } = sources(model, access, bindings);
  const where = [];
  if (plan.period) {
    const time = column('f', model.time_field);
    const type = model.columns[model.time_field].type;
    bindings.push(plan.period.start, plan.period.end_exclusive);
    where.push(`${time} >= ?::${type} AND ${time} < ?::${type}`);
  }
  for (const filter of plan.filters) {
    const d = model.dimensions[filter.dimension];
    where.push(predicate(filter, dimension(d, access), d.type, bindings));
  }
  const keys = plan.group_by ?? [plan.field];
  const dimensions = keys.map((_, i) => '__k' + i);
  const groupKeys = keys.map((key, i) =>
    dimension(model.dimensions[key], access) + ' AS ' + dimensions[i]);
  ctes.push(`population AS (
  SELECT ${[...groupKeys, 'f.*'].join(', ')}
  FROM facts f ${joins.join('\n  ')}
  WHERE ${terms(where)}
)`);
  const { answer, order, projection, extra } = plan.field
    ? profile(model, plan) : analyze(model, plan, bindings, dimensions);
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
  // Full and verified forms produce the same rows for this authorized plan.
  return { sql, bindings, cacheKey: 'catalog' };
}
