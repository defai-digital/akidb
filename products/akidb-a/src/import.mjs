// Licensed under the Apache License, Version 2.0.

import { AnalysisError, check, fields, identifier, positive } from './contract.mjs';
import { registerDataset } from './catalog.mjs';

// Only versions checked against files from a released tool. dbt 1.10 and 1.11
// write 0.9. dbt 1.12 writes the version of MetricFlow, 0.214.
const ossieVersions = ['0.1.0', '0.1.1'];
const dbtVersions = ['0.9', '0.214'];
const buckets = ['day', 'week', 'month', 'quarter', 'year'];
const words = '[A-Za-z_][A-Za-z0-9_]*';
const invalid = 'INVALID_DEFINITION';

class Rejected extends Error {
  constructor(outcome) {
    super();
    this.outcome = outcome;
  }
}
const reject = reason => { throw new Rejected({ status: 'unsupported', reason }); };
const need = (...path) => { throw new Rejected({ status: 'needs_input', reason: 'CONTEXT', context: pointer(path) }); };
const pointer = path => path.map(key => '/' + String(key).replaceAll('~', '~0').replaceAll('/', '~1')).join('');

const own = (object, key) => Object.hasOwn(object, key) ? object[key] : undefined;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const subdaily = ['nanosecond', 'microsecond', 'millisecond', 'second', 'minute', 'hour'];
const empty = value => value === undefined || value === null || value === false || value === '' ||
  (typeof value === 'object' && !Object.keys(value).length);

/** Accept plain JSON data only, within a fixed depth. */
function bounded(value, depth = 0) {
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return;
  check(typeof value === 'object' && depth < 64, invalid);
  check(Array.isArray(value) || [Object.prototype, null].includes(Object.getPrototypeOf(value)), invalid);
  for (const key of Object.keys(value)) bounded(value[key], depth + 1);
}

function list(value, limit = 1000) {
  if (value === undefined || value === null) return [];
  check(Array.isArray(value) && value.length <= limit && value.every(record), invalid);
  return value;
}

function text(value) {
  check(identifier(value), invalid);
  return value;
}

// An attribute this importer does not know can change the meaning of a value.
const descriptive = ['name', 'label', 'description', 'ai_context', 'config', 'metadata', 'datatype', 'custom_extensions'];
function known(object, keys) {
  const extra = Object.keys(object).some(key => !keys.includes(key) && !descriptive.includes(key) && !empty(object[key]));
  if (extra) reject('ATTRIBUTE');
}

/** Parse arithmetic over operands. Return undefined for anything else. */
function arithmetic(source, operand) {
  const tokens = [];
  const pattern = new RegExp(`\\s*(?:(${operand})|([-+*/()]))`, 'iy');
  const end = source.trimEnd().length;
  while (pattern.lastIndex < end) {
    const match = pattern.exec(source);
    if (!match || tokens.length >= 64) return;
    tokens.push(match[1] === undefined ? match[2] : { operand: match[1] });
  }
  let next = 0;
  function factor() {
    const token = tokens[next++];
    if (token?.operand) return token;
    const inner = token === '(' && sum();
    return inner && tokens[next++] === ')' ? inner : undefined;
  }
  function chain(parse, operators) {
    let left = parse();
    while (left && Object.hasOwn(operators, tokens[next])) {
      const op = operators[tokens[next++]];
      const right = parse();
      left = right && { op, left, right };
    }
    return left;
  }
  const product = () => chain(factor, { '*': 'multiply', '/': 'divide' });
  const sum = () => chain(product, { '+': 'add', '-': 'subtract' });
  const tree = sum();
  return next === tokens.length ? tree : undefined;
}

function convertTree(tree, leaf) {
  return tree.operand ? leaf(tree.operand) : { op: tree.op, left: convertTree(tree.left, leaf), right: convertTree(tree.right, leaf) };
}

/** Collect drafts and one report entry for each source object. */
function importer(context) {
  const report = [];
  const drafts = new Map();
  const version = own(context, 'dimension_version') ?? 1;
  check(positive(version), 'INVALID_CONTEXT');

  function dataset(source) {
    const given = own(context.datasets, source);
    if (given === undefined) need('datasets', source);
    for (const key of ['dataset', 'version', 'columns', 'grain']) if (!own(given, key)) need('datasets', source, key);
    if (!own(given.columns, 'workspace_id')) need('datasets', source, 'columns', 'workspace_id');
    return given;
  }
  function column(source, key) {
    const { columns } = dataset(source);
    if (!own(columns, key)) need('datasets', source, 'columns', key);
    return key;
  }
  function draftOf(source) {
    if (!drafts.has(source)) {
      const { dataset: name, version: revision, columns, grain, time_field } = dataset(source);
      const draft = { dataset: name, version: revision, columns, grain, ...(time_field && { time_field }),
        relationships: {}, dimensions: {}, metrics: {} };
      const probe = { version: 1, aggregation: 'count', unit: 'rows' };
      try {
        registerDataset({ ...draft, metrics: { probe } });
      } catch {
        throw new AnalysisError('INVALID_CONTEXT');
      }
      drafts.set(source, draft);
    }
    return drafts.get(source);
  }

  // The catalog decides what is valid. Try each addition by itself, so that
  // one bad definition cannot remove the rest of a draft.
  function add(source, section, key, definition) {
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(key) || Object.hasOwn(draftOf(source)[section], key)) reject('NAME');
    const draft = draftOf(source);
    const candidate = { ...draft, [section]: { ...draft[section], [key]: definition } };
    const filler = Object.hasOwn(candidate.dimensions, 'probe') ? 'probe_rows' : 'probe';
    try {
      registerDataset(Object.keys(candidate.metrics).length ? candidate
        : { ...candidate, metrics: { [filler]: { version: 1, aggregation: 'count', unit: 'rows' } } });
    } catch {
      reject('REGISTRATION');
    }
    draft[section][key] = definition;
  }

  function settle(entry, convert) {
    try {
      Object.assign(entry, { status: 'converted' }, convert());
    } catch (error) {
      if (!(error instanceof Rejected)) throw error;
      Object.assign(entry, error.outcome);
    }
  }
  function entryOf(kind, name, path) {
    const entry = { kind, name, path: pointer(path) };
    report.push(entry);
    return entry;
  }

  // Keep text the catalog accepts and note what was left out.
  function annotated({ description, synonyms = [] }) {
    const notes = [];
    const result = {};
    if (!empty(description)) {
      if (identifier(description) && description.trim()) result.description = description;
      else notes.push('DESCRIPTION_OMITTED');
    }
    if (!empty(synonyms)) {
      if (Array.isArray(synonyms) && synonyms.length <= 8 &&
          synonyms.every(item => identifier(item) && item.trim() && item.length <= 64)) result.synonyms = synonyms;
      else notes.push('SYNONYMS_OMITTED');
    }
    return { result, notes };
  }
  const noted = notes => notes.length ? { notes } : {};

  function metricContext(name) {
    const given = own(context.metrics, name);
    if (!own(given ?? {}, 'unit')) need('metrics', name, 'unit');
    return { version: own(given, 'version') ?? 1, unit: given.unit };
  }

  /** Attach a dimension to its own dataset, or to a fact through one relationship. */
  function attach(target, prefix, relationship, dimension) {
    const { source, name, column: key, granularity } = dimension;
    const { result } = annotated(dimension);
    // Synonyms must name one dimension. A time column becomes several.
    if (granularity || relationship) delete result.synonyms;
    const definition = { version, column: column(source, key), ...(relationship && { relationship }), ...result };
    const exposed = prefix ? prefix + '__' + name : name;
    if (!granularity) return add(target, 'dimensions', exposed, definition);
    for (const bucket of buckets.slice(buckets.indexOf(granularity))) add(target, 'dimensions', exposed + '__' + bucket, { ...definition, bucket });
  }

  return {
    report, column, dataset, add, settle, entryOf, annotated, noted, metricContext,
    /** Count rows with a value. A required column always has one. */
    counted(source, key) {
      const required = dataset(source).columns[column(source, key)].nullable === false;
      return required ? [] : [{ column: key, op: 'not_null' }];
    },
    /** Remove generated metrics that no converted metric refers to. */
    prune(names) {
      for (const { metrics } of drafts.values()) {
        const used = JSON.stringify(metrics);
        for (const name of names) if (!used.includes(`"metric":"${name}"`)) delete metrics[name];
      }
    },
    finish(format, format_version, dimensions, relationships) {
      const facts = [...drafts].filter(([, draft]) => Object.keys(draft.metrics).length).map(([source]) => source);
      const joined = [];
      for (const { entry, from, key, to, target, prefix, name } of relationships) {
        settle(entry, () => {
          if (!key || !target) reject('RELATIONSHIP');
          if (!facts.includes(from)) reject('UNUSED');
          const lookup = dataset(to);
          add(from, 'relationships', name, { table: lookup.dataset, version: lookup.version, cardinality: 'many_to_one',
            key: column(from, key), target_key: column(to, target), columns: lookup.columns });
          joined.push({ from, to, prefix, name });
        });
      }
      for (const dimension of dimensions) {
        settle(dimension.entry, () => {
          if (dimension.reason) reject(dimension.reason);
          const uses = [...facts.filter(fact => fact === dimension.source).map(fact => [fact]),
            ...joined.filter(join => join.to === dimension.source).map(join => [join.from, join.prefix, join.name])];
          if (!uses.length) reject('UNUSED');
          // One source dimension can add several. Keep all of them or none.
          const before = uses.map(([fact]) => [drafts.get(fact), { ...drafts.get(fact).dimensions }]);
          try {
            for (const use of uses) attach(...use, ...Array(3 - use.length), dimension);
          } catch (error) {
            for (const [draft, kept] of before) draft.dimensions = kept;
            throw error;
          }
          return noted([...dimension.notes ?? [], ...annotated(dimension).notes]);
        });
      }
      return {
        format, format_version, complete: report.every(entry => ['converted', 'ignored'].includes(entry.status)),
        drafts: facts.map(source => drafts.get(source)), report,
      };
    },
  };
}

// ---- Apache Ossie ----

function ossieExpression(holder) {
  const dialects = record(holder.expression) ? holder.expression.dialects : holder.expression;
  const ansi = list(dialects).find(item => item.dialect === 'ANSI_SQL');
  return typeof ansi?.expression === 'string' ? ansi.expression.trim() : '';
}
const bare = expression => new RegExp(`^${words}$`).test(expression) ? expression : undefined;
const synonymsOf = ({ ai_context }) => record(ai_context) ? ai_context.synonyms : undefined;

function importOssie(document, context) {
  const work = importer(context);
  const dimensions = [];
  const relationships = [];
  const seen = new Set();
  for (const [m, model] of list(document.semantic_model, 200).entries()) {
    const datasets = new Map();
    for (const [d, dataset] of list(model.datasets, 200).entries()) {
      const source = text(dataset.name);
      check(!seen.has(source) && seen.add(source).size <= 200, invalid);
      const columns = new Map();
      datasets.set(source, columns);
      for (const [f, field] of list(dataset.fields).entries()) {
        const name = text(field.name);
        const column = bare(ossieExpression(field));
        columns.set(name, column);
        if (!record(field.dimension)) continue;
        dimensions.push({ entry: work.entryOf('dimension', name, ['semantic_model', m, 'datasets', d, 'fields', f]),
          source, name, column, reason: column ? undefined : 'EXPRESSION', description: field.description,
          synonyms: synonymsOf(field), granularity: field.dimension.is_time === true ? 'day' : undefined });
      }
    }
    const links = list(model.relationships);
    for (const [r, link] of links.entries()) {
      const { from, to, from_columns, to_columns } = link;
      check([from_columns, to_columns].every(Array.isArray), invalid);
      const single = from_columns.length === 1 && to_columns.length === 1 && datasets.has(from) && datasets.has(to);
      const name = text(link.name);
      relationships.push({ entry: work.entryOf('relationship', name, ['semantic_model', m, 'relationships', r]),
        name, from, to, key: single && bare(from_columns[0]), target: single && bare(to_columns[0]),
        prefix: links.filter(other => other.from === from && other.to === to).length === 1 ? to : name });
    }

    // A name can be a field or a physical column. Refuse it when they differ.
    function resolve(qualifier, name) {
      const sources = qualifier ? [qualifier] : datasets.size === 1 ? [...datasets.keys()]
        : [...datasets.keys()].filter(source => datasets.get(source).has(name));
      if (sources.length !== 1 || !datasets.has(sources[0])) reject('EXPRESSION');
      const [source] = sources;
      const fields = datasets.get(source);
      const column = fields.has(name) ? fields.get(name) : name;
      if (!column || (column !== name && own(work.dataset(source).columns, name))) reject('EXPRESSION');
      return { source, column: work.column(source, column) };
    }
    const reference = `(?:(${words})\\.)?(${words})`;
    const call = new RegExp(`^(SUM|MIN|MAX|AVG|COUNT)\\s*\\(\\s*(?:(DISTINCT)\\s+)?${reference}\\s*\\)$`, 'i');
    const rows = /^(?:COUNT\s*\(\s*\*\s*\)|(?:SUM|COUNT)\s*\(\s*1\s*\))$/i;
    const ratio = /^(SUM\s*\([^()]*\))\s*\/\s*(?:NULLIF\s*\(\s*(SUM\s*\([^()]*\))\s*,\s*0\s*\)|(SUM\s*\([^()]*\)))$/i;
    function aggregate(expression) {
      if (rows.test(expression)) {
        if (datasets.size !== 1) reject('EXPRESSION');
        return { source: [...datasets.keys()][0], definition: { aggregation: 'count' } };
      }
      const match = call.exec(expression);
      const fn = match?.[1].toUpperCase();
      if (!match || (match[2] && fn !== 'COUNT')) reject('EXPRESSION');
      const { source, column } = resolve(match[3], match[4]);
      if (match[2]) return { source, definition: { aggregation: 'count_distinct', column } };
      if (fn !== 'COUNT') return { source, definition: { aggregation: fn.toLowerCase(), column } };
      const [filter] = work.counted(source, column);
      return { source, definition: { aggregation: 'count', ...(filter && { filter }) } };
    }
    function metricOf(expression) {
      const parts = ratio.exec(expression);
      if (!parts) return aggregate(expression);
      const numerator = aggregate(parts[1]);
      const denominator = aggregate(parts[2] ?? parts[3]);
      if (numerator.source !== denominator.source || !numerator.definition.column || !denominator.definition.column) {
        reject('EXPRESSION');
      }
      return { source: numerator.source, definition: { aggregation: 'ratio_of_sums',
        numerator: numerator.definition.column, denominator: denominator.definition.column } };
    }
    for (const [i, metric] of list(model.metrics).entries()) {
      const name = text(metric.name);
      work.settle(work.entryOf('metric', name, ['semantic_model', m, 'metrics', i]), () => {
        known(metric, ['expression']);
        const { source, definition } = metricOf(ossieExpression(metric));
        const { result, notes } = work.annotated({ description: metric.description, synonyms: synonymsOf(metric) });
        work.add(source, 'metrics', name, { ...work.metricContext(name), ...definition, ...result });
        return work.noted(notes);
      });
    }
  }
  return work.finish('ossie', document.version, dimensions, relationships);
}

// ---- dbt semantic manifest ----

const aggregations = { sum: 'sum', count: 'count', count_distinct: 'count_distinct', average: 'avg', min: 'min', max: 'max' };
const comparisons = { '=': 'eq', '<>': 'neq', '!=': 'neq', '<': 'lt', '<=': 'lte', '>': 'gt', '>=': 'gte' };
const templates = filter => list(filter?.where_filters).map(item => text(item.where_sql_template).trim());

function importDbt(document, context, version) {
  const work = importer(context);
  const models = new Map();
  const measures = new Map();
  const dimensions = [];
  const relationships = [];
  const all = list(document.semantic_models, 200);
  for (const [m, model] of all.entries()) {
    const name = text(model.name);
    check(!models.has(name), invalid);
    const entities = list(model.entities);
    const info = { name, columns: new Map(), time: model.defaults?.agg_time_dimension,
      primary: model.primary_entity ?? entities.find(entity => entity.type === 'primary')?.name };
    models.set(name, info);
    for (const [d, dimension] of list(model.dimensions).entries()) {
      const key = text(dimension.name);
      const column = bare(dimension.expr ?? key);
      const time = dimension.type === 'time';
      info.columns.set(key, { column, time });
      const declared = time ? dimension.type_params?.time_granularity ?? 'day' : undefined;
      const finer = subdaily.includes(declared);
      const granularity = finer ? 'day' : declared;
      dimensions.push({ entry: work.entryOf('dimension', key, ['semantic_models', m, 'dimensions', d]), source: name,
        name: key, column, granularity, description: dimension.description,
        notes: finer ? ['DAY_BUCKETS'] : [], reason: !column ? 'EXPRESSION'
          : dimension.type_params?.validity_params || time && !buckets.includes(granularity) ? 'ATTRIBUTE' : undefined });
    }
    for (const [e, entity] of entities.entries()) {
      if (entity.type !== 'foreign') continue;
      const key = text(entity.name);
      const targets = all.filter(other => other !== model &&
        list(other.entities).some(item => item.name === key && ['primary', 'unique'].includes(item.type)));
      const target = targets.length === 1 && targets[0].entities.find(item => item.name === key);
      relationships.push({ entry: work.entryOf('relationship', key, ['semantic_models', m, 'entities', e]),
        name: key, prefix: key, from: name, to: targets[0]?.name,
        key: bare(entity.expr ?? key), target: target && bare(target.expr ?? key) });
    }
    for (const [i, measure] of list(model.measures).entries()) {
      const key = text(measure.name);
      check(!measures.has(key), invalid);
      measures.set(key, { model: info, measure, path: ['semantic_models', m, 'measures', i], used: false });
    }
  }

  // One comparison between a column of the fact and a literal.
  const condition = new RegExp(`^\\{\\{\\s*Dimension\\(\\s*(['"])(${words})__(${words})\\1\\s*\\)\\s*\\}\\}\\s*` +
    `(?:(IS\\s+NOT\\s+NULL)|(IS\\s+NULL)|(=|<>|!=|<=|>=|<|>)\\s*(?:'((?:[^']|'')*)'|(-?\\d+(?:\\.\\d+)?)))$`, 'i');
  function predicate(model, template) {
    const match = condition.exec(template);
    const found = match && model.columns.get(match[3]);
    if (!found?.column || found.time || match[2] !== model.primary) reject('FILTER');
    const column = work.column(model.name, found.column);
    if (match[4] || match[5]) return { column, op: match[4] ? 'not_null' : 'is_null' };
    return { column, op: comparisons[match[6]], value: match[7]?.replaceAll("''", "'") ?? match[8] };
  }

  /** Reduce a simple metric to one aggregate over one fact with at most one predicate. */
  function simple(metric, filters = []) {
    known(metric, ['type', 'type_params', 'filter']);
    const params = metric.type_params;
    known(params, ['measure', 'input_measures', 'metric_aggregation_params', 'expr', 'fill_nulls_with', 'join_to_timespine',
      'is_private']);
    let source;
    const input = params.measure;
    if (record(input)) {
      known(input, ['filter', 'alias', 'fill_nulls_with', 'join_to_timespine']);
      source = measures.get(input.name);
      if (!source) reject('DEPENDENCY');
      source.used = true;
    } else {
      const direct = params.metric_aggregation_params;
      if (!record(direct) || !models.has(direct.semantic_model)) reject('DEPENDENCY');
      source = { model: models.get(direct.semantic_model),
        measure: { ...direct, semantic_model: undefined, name: metric.name, expr: params.expr } };
    }
    for (const holder of [params, input ?? {}]) {
      if (holder.join_to_timespine || !empty(holder.fill_nulls_with)) reject('NULL_FILL');
    }
    const { model, measure } = source;
    if (!empty(measure.non_additive_dimension)) reject('AGGREGATION');
    known(measure, ['agg', 'expr', 'agg_time_dimension', 'create_metric']);
    const time = model.columns.get(measure.agg_time_dimension ?? model.time)?.column;
    if (!work.dataset(model.name).time_field) need('datasets', model.name, 'time_field');
    if (time !== work.dataset(model.name).time_field) reject('TIME_FIELD');
    const predicates = [...templates(metric.filter), ...templates(input?.filter), ...filters]
      .map(template => predicate(model, template));
    const expression = String(measure.expr ?? measure.name).trim();
    const aggregation = own(aggregations, String(measure.agg));
    if (!aggregation) reject('AGGREGATION');
    const result = { aggregation };
    if (expression === '1' && ['sum', 'count'].includes(aggregation)) result.aggregation = 'count';
    else if (!bare(expression)) reject('EXPRESSION');
    else if (aggregation === 'count') predicates.push(...work.counted(model.name, expression));
    else result.column = work.column(model.name, expression);
    if (predicates.length > 1) reject('FILTER');
    return { source: model.name, definition: { ...result, ...(predicates.length && { filter: predicates[0] }) } };
  }

  const metrics = new Map();
  for (const [i, metric] of list(document.metrics).entries()) {
    const name = text(metric.name);
    check(!metrics.has(name) && record(metric.type_params), invalid);
    metrics.set(name, { metric, entry: work.entryOf('metric', name, ['metrics', i]) });
  }

  // Convert inputs first. A metric that is still being converted is a cycle.
  function convert(name) {
    const item = metrics.get(name);
    if (!item || item.active) reject('DEPENDENCY');
    if (!item.entry.status) {
      item.active = true;
      work.settle(item.entry, () => {
        const { source, definition, notes = [] } = definitionOf(item.metric);
        const text = work.annotated(item.metric);
        work.add(source, 'metrics', name, { ...work.metricContext(name), ...definition, ...text.result });
        item.source = source;
        return work.noted([...notes, ...text.notes]);
      });
      item.active = false;
    }
    if (item.entry.status !== 'converted') reject('DEPENDENCY');
    return item;
  }
  const years = new Set();
  function reference(input, notes) {
    known(input, ['alias', 'offset_window']);
    const { source } = convert(input.name);
    const { version: pinned, unit } = work.metricContext(input.name);
    const base = { metric: input.name, version: pinned };
    if (empty(input.offset_window)) return { source, ref: base };
    const { count, granularity } = input.offset_window;
    if (!positive(count) || !/^years?$/.test(granularity)) reject('WINDOW');
    const name = `${input.name}_prior_${count}_year`;
    if (metrics.has(name)) reject('NAME');
    if (!years.has(name)) {
      work.add(source, 'metrics', name, { version: 1, unit, aggregation: 'prior_period', base,
        offset: { unit: 'year', count } });
      years.add(name);
    }
    notes.push('LEAP_DAY');
    return { source, ref: { metric: name, version: 1 } };
  }
  function derived(inputs, expression) {
    const notes = [];
    const refs = new Map(inputs.map(input => [input.alias ?? input.name, reference(input, notes)]));
    const sources = new Set([...refs.values()].map(item => item.source));
    if (refs.size !== inputs.length || sources.size !== 1) reject('DEPENDENCY');
    const tree = arithmetic(expression, words);
    if (!tree) reject('EXPRESSION');
    return { source: [...sources][0], notes: [...new Set(notes)], definition: { aggregation: 'derived',
      expression: convertTree(tree, name => refs.get(name)?.ref ?? reject('EXPRESSION')) } };
  }
  // A setting for empty buckets changes the numbers, whichever metric has it.
  function plain(params, keys) {
    if (params.join_to_timespine || !empty(params.fill_nulls_with)) reject('NULL_FILL');
    known(params, [...keys, 'input_measures', 'is_private']);
  }
  const additive = ({ definition }) => ['count', 'sum'].includes(definition.aggregation);

  function ratio(metric) {
    plain(metric.type_params, ['numerator', 'denominator']);
    const inputs = [metric.type_params.numerator, metric.type_params.denominator];
    check(inputs.every(record), invalid);
    const direct = inputs.every(input => metrics.get(input.name)?.metric.type === 'simple' && empty(input.offset_window));
    const parts = direct ? inputs.map(input => {
      known(input, ['alias', 'filter']);
      return simple(metrics.get(input.name).metric, [...templates(input.filter), ...templates(metric.filter)]);
    }) : [];
    if (direct && parts.every(additive)) {
      if (parts[0].source !== parts[1].source) reject('DEPENDENCY');
      return { source: parts[0].source,
        definition: { aggregation: 'ratio', numerator: parts[0].definition, denominator: parts[1].definition } };
    }
    if ([metric, ...inputs].some(item => !empty(item.filter))) reject('FILTER');
    return derived([{ ...inputs[0], alias: 'numerator' }, { ...inputs[1], alias: 'denominator' }], 'numerator / denominator');
  }

  function cumulative({ type_params: params, filter }) {
    plain(params, ['measure', 'cumulative_type_params', 'grain_to_date']);
    known(params.cumulative_type_params?.metric ?? {}, ['alias', 'filter']);
    const { metric, grain_to_date = params.grain_to_date, period_agg = 'first', ...rest } = params.cumulative_type_params ?? {};
    const unit = grain_to_date ?? params.grain_to_date;
    if (!empty(rest) && Object.values(rest).some(value => !empty(value))) reject('WINDOW');
    if (!['month', 'quarter', 'year'].includes(unit)) reject('WINDOW');
    if (!empty(filter)) reject('FILTER');
    // The base must exist as a metric, because a cumulative metric refers to one.
    const name = metric?.name ?? (record(params.measure) ? [...metrics] : []).find(([, item]) => item.metric.type === 'simple' &&
      empty(item.metric.filter) && JSON.stringify(item.metric.type_params.measure) === JSON.stringify(params.measure))?.[0];
    if (!name || !empty(metric?.filter)) reject('DEPENDENCY');
    const { source, ref } = reference({ name }, []);
    // By default dbt shows the first day's value in a coarser bucket. AkiDB-A
    // covers the whole bucket. Both agree for daily buckets.
    return { source, notes: period_agg === 'last' ? [] : ['PERIOD_END'],
      definition: { aggregation: 'cumulative', base: ref, window: { to_date: unit } } };
  }

  function definitionOf(metric) {
    known(metric, ['type', 'type_params', 'filter']);
    const { type, type_params: params } = metric;
    if (type === 'simple') return simple(metric);
    if (type === 'ratio') return ratio(metric);
    if (type === 'cumulative') return cumulative(metric);
    if (type !== 'derived') reject('METRIC_TYPE');
    if (!empty(metric.filter)) reject('FILTER');
    plain(params, ['metrics', 'expr']);
    return derived(list(params.metrics), text(params.expr));
  }
  for (const name of metrics.keys()) {
    try {
      convert(name);
    } catch (error) {
      if (!(error instanceof Rejected)) throw error;
    }
  }
  work.prune(years);
  for (const [name, { path, used }] of measures) {
    if (!used) Object.assign(work.entryOf('measure', name, path), { status: 'ignored', reason: 'UNUSED' });
  }
  for (const [i, query] of list(document.saved_queries).entries()) {
    Object.assign(work.entryOf('saved_query', text(query.name), ['saved_queries', i]), { status: 'ignored', reason: 'UNUSED' });
  }
  return work.finish('dbt', version, dimensions, relationships);
}

/** Convert parsed definitions into unregistered drafts and a report. Reads nothing else. */
export function importSemanticModel(document, context) {
  bounded(document);
  check(record(document), invalid);
  try {
    bounded(context);
    fields(context, ['datasets', 'metrics'], ['dimension_version']);
    check(record(context.datasets) && record(context.metrics));
    for (const given of Object.values(context.datasets)) {
      fields(given, [], ['dataset', 'version', 'columns', 'grain', 'time_field']);
      check(!own(given, 'columns') || record(given.columns));
    }
    for (const given of Object.values(context.metrics)) fields(given, [], ['unit', 'version']);
  } catch {
    throw new AnalysisError('INVALID_CONTEXT');
  }
  if (Object.hasOwn(document, 'semantic_model')) {
    check(ossieVersions.includes(document.version), 'UNSUPPORTED_VERSION');
    return importOssie(document, context);
  }
  check(Object.hasOwn(document, 'semantic_models'), invalid);
  const { major_version, minor_version } = document.project_configuration?.dsi_package_version ?? {};
  const version = `${major_version}.${minor_version}`;
  check(dbtVersions.includes(version), 'UNSUPPORTED_VERSION');
  return importDbt(document, context, version);
}
