// Licensed under the Apache License, Version 2.0.

import { once } from 'node:events';
import { analyze, profileDataset } from './analysis.mjs';
import { startAnalysis } from './analysis-session.mjs';
import { AnalysisError, check, fields, freeze, identifier, items, names } from './contract.mjs';
import { compiledMetric } from './metrics.mjs';
import { createMcpAnalysisSessions } from './mcp-sessions.mjs';
import { createAnalyticsRuntime } from './runtime.mjs';
import { explainChange } from './statistics.mjs';

const current = '2026-07-28';
const handshakes = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const supported = [current, ...handshakes];
const prefix = 'io.modelcontextprotocol/';
const lineLimit = 64 * 1024;

// Fixed text. Descriptions from the model are data and appear only in results.
const instructions = 'Call list_metrics first and use only the names it returns. ' +
  'Keep decimal strings as they are. Report warnings and errors instead of guessing a value.';

const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const text = { type: 'string' };
const named = (minItems, maxItems) => ({ type: 'array', items: text, minItems, maxItems, uniqueItems: true });
const count = maximum => ({ type: 'integer', minimum: 1, maximum });
const day = { type: 'string', description: 'A UTC date such as 2026-01-31.' };
const period = object({ start: day, end_exclusive: day }, ['start', 'end_exclusive']);
const common = {
  filters: { type: 'array', maxItems: 8, items: object({
    dimension: text, op: { enum: ['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'is_null', 'not_null'] }, value: text,
  }, ['dimension', 'op']) },
  budget: object({ max_rows: count(10_000), timeout_ms: count(60_000) }),
};
const tool = (name, description, properties, required) => ({
  name, description, inputSchema: object(properties, required),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
});
const analysisBudget = object({ max_queries: count(40), timeout_ms: count(120_000), max_depth: count(3),
  top_k: count(10), max_candidate_dimensions: count(5) });
const analysisPeriod = object({ ...period.properties, timezone: { const: 'UTC' } }, period.required);
const goalInputs = Object.fromEntries([
  ['diagnose_change', { allowed_dimensions: named(0, 5) },
    { include_document_evidence: { const: false }, drill_down: { type: 'boolean' } }],
  ['discover_anomaly', { time_dimension: text }, { season_length: count(366) }],
  ['profile_quality', { time_dimension: text, allowed_dimensions: named(0, 5) }, {}],
  ['compare_groups', { group_dimension: text, unit_dimension: text, groups: named(2, 5) }, {}],
].map(([goal, required, optional]) => {
  const base = { goal: { const: goal }, dataset: text, metric: text,
    period: analysisPeriod, ...(goal !== 'compare_groups' && { baseline_period: analysisPeriod }), ...required };
  return [goal, object({ ...base, budget: analysisBudget, ...optional }, Object.keys(base))];
}));
const sessionId = { session_id: text };
const localMutation = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

const tools = freeze([
  tool('list_metrics', 'List the metrics, dimensions and limits available to you.', {}),
  tool('explain_metric', 'Show how one metric is defined, its row grain and its time field.',
    { metric: text }, ['metric']),
  tool('query_metrics', 'Compute exact metrics, optionally by group. Cumulative and prior-period metrics need a ' +
    'period of whole buckets and one bucketed time dimension in group_by.', {
    metrics: named(1, 12), group_by: named(0, 6), grouping: { enum: ['detail', 'rollup', 'cube'] }, period,
    top_k: object({ metric: text, limit: count(10_000) }, ['metric', 'limit']), ...common,
  }, ['metrics']),
  tool('profile_dimension', 'Count the exact values of one dimension marked profile in list_metrics.',
    { dimension: text, period, ...common }, ['dimension']),
  tool('compare_periods', 'Compare metrics between two periods, by group. Groups cannot use the time field.',
    { metrics: named(1, 12), group_by: named(0, 6), current: period, previous: period, ...common },
    ['metrics', 'current', 'previous']),
  tool('explain_change', 'Split the change of one count or sum metric between two periods into contributions by ' +
    'dimension that add up to the total. This shows association, not cause.',
    { metric: text, dimensions: named(1, 6), current: period, previous: period, ...common },
    ['metric', 'dimensions', 'current', 'previous']),
  tool('diagnose_change', 'Verify the exact change in a count or sum and rank contributions independently ' +
    'for each approved dimension. Set drill_down to follow the strongest group in order. ' +
    'An opted-in ratio of sums uses symmetric attribution. ' +
    'Requires known snapshot coverage for both periods.', {
    metric: text, allowed_dimensions: named(0, 5), current: period, previous: period, drill_down: { type: 'boolean' },
    budget: analysisBudget,
  }, ['metric', 'allowed_dimensions', 'current', 'previous']),
  tool('discover_anomaly', 'Find anomalous points and sustained shifts against a fixed UTC baseline. ' +
    'Use an authorized day or month time dimension and two adjacent periods.', {
    metric: text, time_dimension: text, current: period, baseline: period, season_length: count(366),
    budget: analysisBudget,
  }, ['metric', 'time_dimension', 'current', 'baseline']),
  {
    name: 'start_analysis',
    description: 'Start a bounded analysis on the authorized snapshot and retain its status and result locally.',
    inputSchema: { type: 'object', oneOf: Object.values(goalInputs) },
    annotations: { ...localMutation, idempotentHint: false },
  },
  tool('get_analysis_status', 'Get a local analysis status and its used budget.', sessionId, ['session_id']),
  tool('get_analysis_result', 'Get a completed or partial analysis result, or the current status.',
    sessionId, ['session_id']),
  {
    ...tool('cancel_analysis', 'Request cancellation for a local analysis.', sessionId, ['session_id']),
    annotations: { ...localMutation, idempotentHint: true },
  },
  tool('get_analysis_evidence', 'Get one published evidence metadata record by session and evidence ID.',
    { ...sessionId, evidence_id: text }, ['session_id', 'evidence_id']),
]);

const pick = (source, keys) => Object.fromEntries(
  keys.filter(key => Object.hasOwn(source, key)).map(key => [key, source[key]]));

// Show structure only. Hide filter values and inputs outside the policy.
function visible(node, allowed) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return node;
  if (Object.hasOwn(node, 'metric') && !allowed.includes(node.metric)) return { restricted: true };
  return Object.fromEntries(Object.entries(node).map(([key, value]) =>
    [key, key === 'filter' ? pick(value, ['column', 'op']) : visible(value, allowed)]));
}

function decimal(value) {
  const [, sign, whole, fraction = ''] = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value);
  return { units: BigInt(sign + whole + fraction), scale: fraction.length };
}

function fixed(units, scale) {
  const digits = String(units < 0n ? -units : units).padStart(scale + 1, '0');
  const split = digits.length - scale;
  return (units < 0n ? '-' : '') + digits.slice(0, split) + (scale ? '.' + digits.slice(split) : '');
}

/** Subtract displayed values exactly. Both values of one metric share a scale. */
function change(now, then) {
  if (now === null || then === null) return { difference: null, relative_change: null };
  const { units: a, scale } = decimal(now);
  const { units: b } = decimal(then);
  let relative_change = null;
  if (b) {
    const size = b < 0n ? -b : b;
    const scaled = (b < 0n ? b - a : a - b) * 100_000_000n;
    const positive = scaled < 0n ? -scaled : scaled;
    let quotient = positive / size;
    const twice = positive % size * 2n;
    if (twice > size || (twice === size && quotient % 2n)) quotient++;
    relative_change = fixed(scaled < 0n ? -quotient : quotient, 8);
  }
  return { difference: fixed(a - b, scale), relative_change };
}

// Pair rows by group key, in the order of the newer result.
function pairRows(keys, newer, older) {
  const id = row => JSON.stringify(keys.map(key => row[key]));
  const pairs = new Map(newer.rows.map(row => [id(row), { now: row }]));
  for (const row of older.rows) pairs.set(id(row), { ...pairs.get(id(row)), then: row });
  return [...pairs.values()];
}

function operations({ policy, read }, runtime) {
  const { dataset: model } = policy;
  const allowed = {
    metrics: input => names(input, policy.metrics, 'UNKNOWN_METRIC'),
    dimensions: input => names(input, policy.dimensions, 'UNKNOWN_DIMENSION'),
  };
  const reuse = { principal_id: 'local-operator', policy_version: '1', source_version: '1',
    data_revision: policy.snapshot.id };

  // An unknown and a restricted name must look the same, so check names here.
  // The SDK validates everything else.
  function plan(args) {
    const { max_rows, timeout_ms } = policy.budget;
    const shared = { dataset: model.dataset, version: model.version, mode: 'exact', budget: { max_rows, timeout_ms } };
    if (Object.hasOwn(args, 'budget')) {
      fields(args.budget, [], ['max_rows', 'timeout_ms']);
      Object.assign(shared.budget, args.budget);
    }
    if (Object.hasOwn(args, 'filters')) {
      shared.filters = items(args.filters, 8);
      allowed.dimensions([...new Set(shared.filters.map(filter => filter?.dimension))]);
    }
    return shared;
  }
  const utc = input => ({ timezone: 'UTC', ...input });
  const owner = (signal, options = {}) => runtime.host({ signal, ...options,
    authorize: () => ({ ...policy, read, reuse }) });
  const run = (action, request, signal) => action(model, request, owner(signal));
  const begin = (request, signal) => startAnalysis(model, request,
    owner(signal, pick(policy, ['allow_ratio_contributions', 'comparison_design', 'population_gate'])));
  const sessions = createMcpAnalysisSessions(begin, policy.budget.max_bytes);

  // Several reads answer one call, so they share its time budget. The first
  // read gets the budget as given, because the SDK validates it.
  function within({ budget, ...request }, signal) {
    const start = performance.now();
    let left = budget;
    return async part => {
      check(left === budget || left.timeout_ms > 0, 'TIMEOUT');
      const result = await run(analyze, { ...request, ...part, budget: left }, signal);
      left = { ...budget, timeout_ms: Math.ceil(start + budget.timeout_ms - performance.now()) };
      return { ...result, plan: { ...result.plan, budget } };
    };
  }

  // Two periods never share a time bucket, so a time key would pair nothing.
  function acrossPeriods(input, profile = false) {
    const keys = allowed.dimensions(input);
    if (profile) check(keys.every(key => policy.profiles.includes(key)), 'UNKNOWN_DIMENSION');
    check(keys.every(key => model.dimensions[key].relationship || model.dimensions[key].column !== model.time_field));
    return keys;
  }

  return {
    list_metrics(args) {
      fields(args, []);
      const { max_rows, timeout_ms } = policy.budget;
      return {
        dataset: model.dataset, version: model.version, snapshot: policy.snapshot, ...pick(model, ['time_field']),
        metrics: policy.metrics.map(name => ({ name,
          ...pick(model.metrics[name], ['version', 'unit', 'aggregation', 'description', 'synonyms']) })),
        dimensions: policy.dimensions.map(name => ({ name,
          ...pick(model.dimensions[name], ['version', 'type', 'bucket', 'unit', 'description', 'synonyms']),
          profile: policy.profiles.includes(name) })),
        limits: { max_rows, timeout_ms },
      };
    },
    explain_metric(args) {
      fields(args, ['metric']);
      const [name] = allowed.metrics([args.metric]);
      return { name, ...visible(model.metrics[name], policy.metrics),
        grain: model.grain, ...pick(model, ['time_field']) };
    },
    query_metrics(args, signal) {
      fields(args, ['metrics'], ['group_by', 'grouping', 'filters', 'period', 'top_k', 'budget']);
      const request = { ...plan(args), ...pick(args, ['grouping', 'top_k']),
        metrics: allowed.metrics(args.metrics), group_by: allowed.dimensions(args.group_by ?? []) };
      if (Object.hasOwn(args, 'period')) request.period = utc(args.period);
      return run(analyze, request, signal);
    },
    profile_dimension(args, signal) {
      fields(args, ['dimension'], ['filters', 'period', 'budget']);
      const [field] = names([args.dimension], policy.profiles, 'UNKNOWN_DIMENSION');
      const request = { ...plan(args), field };
      if (Object.hasOwn(args, 'period')) request.period = utc(args.period);
      return run(profileDataset, request, signal);
    },
    async compare_periods(args, signal) {
      fields(args, ['metrics', 'current', 'previous'], ['group_by', 'filters', 'budget']);
      const metrics = allowed.metrics(args.metrics);
      const group_by = acrossPeriods(args.group_by ?? []);
      const read = within({ ...plan(args), metrics, group_by }, signal);
      const newer = await read({ period: utc(args.current) });
      const older = await read({ period: utc(args.previous) });
      const value = (row, name) => row ? row[name] : compiledMetric(model, name).counter ? '0' : null;
      const rows = pairRows(group_by, newer, older).map(({ now, then }) => ({
        ...pick(now ?? then, group_by),
        metrics: Object.fromEntries(metrics.map(name => {
          const pair = { current: value(now, name), previous: value(then, name) };
          return [name, { ...pair, ...change(pair.current, pair.previous) }];
        })),
      }));
      return { schema: newer.schema, rows, source: newer.source, plans: { current: newer.plan, previous: older.plan },
        warnings: [...new Set([...newer.warnings, ...older.warnings])] };
    },
    async explain_change(args, signal) {
      fields(args, ['metric', 'dimensions', 'current', 'previous'], ['filters', 'budget']);
      const metrics = allowed.metrics([args.metric]);
      const [name] = metrics;
      const { aggregation } = model.metrics[name];
      check(aggregation === 'count' || aggregation === 'sum', 'UNSUPPORTED_METRIC');
      const dimensions = acrossPeriods(args.dimensions);
      const read = within({ ...plan(args), metrics }, signal);
      const results = [];
      for (const span of [args.current, args.previous]) {
        for (const group_by of [dimensions, []]) {
          results.push(await read({ group_by, period: utc(span) }));
        }
      }
      const [newer, after, older, before] = results;
      const warnings = new Set(results.flatMap(result => result.warnings));
      const { type } = newer.schema.find(column => column.name === name);
      const scale = Number(/^DECIMAL\(\d+,(\d+)\)$/.exec(type)?.[1] ?? 0);
      function amount(row) {
        if (row?.[name] === null) warnings.add('NULL_AS_ZERO');
        return row?.[name] ?? fixed(0n, scale);
      }
      const explained = explainChange({
        aggregation, dimensions, scale, before_total: amount(before.rows[0]), after_total: amount(after.rows[0]),
        rows: pairRows(dimensions, newer, older).map(({ now, then }) => ({
          key: dimensions.map(key => (now ?? then)[key]), before: amount(then), after: amount(now) })),
      });
      return { metric: name, ...explained, source: newer.source, plans: { current: newer.plan, previous: older.plan },
        warnings: [...warnings, ...explained.warnings] };
    },
    async diagnose_change(args, signal) {
      fields(args, ['metric', 'allowed_dimensions', 'current', 'previous'], ['budget', 'drill_down']);
      const [metric] = allowed.metrics([args.metric]);
      const dimensions = acrossPeriods(args.allowed_dimensions);
      const handle = await begin({
        goal: 'diagnose_change', dataset: model.dataset, metric, allowed_dimensions: dimensions,
        period: args.current, baseline_period: args.previous, ...pick(args, ['budget', 'drill_down']),
      }, signal);
      return handle.result;
    },
    async discover_anomaly(args, signal) {
      fields(args, ['metric', 'time_dimension', 'current', 'baseline'], ['season_length', 'budget']);
      const [metric] = allowed.metrics([args.metric]);
      const [time_dimension] = allowed.dimensions([args.time_dimension]);
      const handle = await begin({
        goal: 'discover_anomaly', dataset: model.dataset, metric, time_dimension,
        period: args.current, baseline_period: args.baseline, ...pick(args, ['season_length', 'budget']),
      }, signal);
      return handle.result;
    },
    start_analysis(args, signal) {
      const goal = Object.getOwnPropertyDescriptor(args ?? {}, 'goal')?.value;
      check(typeof goal === 'string' && Object.hasOwn(goalInputs, goal));
      const { required, properties } = goalInputs[goal];
      fields(args, required, Object.keys(properties).filter(key => !required.includes(key)));
      check(args.dataset === model.dataset, 'ACCESS_DENIED');
      const [metric] = allowed.metrics([args.metric]);
      if (goal === 'compare_groups') acrossPeriods([args.group_dimension, args.unit_dimension]);
      if (goal === 'discover_anomaly' || goal === 'profile_quality') allowed.dimensions([args.time_dimension]);
      if (goal === 'diagnose_change' || goal === 'profile_quality') acrossPeriods(args.allowed_dimensions, goal === 'profile_quality');
      if (goal === 'profile_quality') {
        const measure = model.metrics[metric];
        check(measure.aggregation === 'count' && !measure.filter, 'UNSUPPORTED_METRIC');
      }
      if (Object.hasOwn(args, 'include_document_evidence')) check(args.include_document_evidence === false);
      return sessions.start(args, signal);
    },
    get_analysis_status: sessions.status,
    get_analysis_result: sessions.result,
    cancel_analysis: sessions.cancel,
    get_analysis_evidence: sessions.evidence,
    finishStart: sessions.finishStart,
    close: sessions.close,
  };
}

const failure = (id, code, message, data) => ({ jsonrpc: '2.0', id, error: { code, message, ...(data && { data }) } });
const invalid = id => failure(id, -32600, 'Invalid Request');
const badParams = id => failure(id, -32602, 'Invalid params');
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const requestId = id => Number.isSafeInteger(id) || identifier(id);

/** Serve one policy and one immutable snapshot to a trusted local client. */
export function createMcpSession({ policy, read, version }) {
  const runtime = createAnalyticsRuntime({ max_concurrent: 1, max_queued: 16 });
  const operation = operations({ policy, read }, runtime);
  const active = new Map();
  const info = { name: 'akidb-a', version };
  const capabilities = { tools: {} };

  async function call(id, params, signal) {
    const { name, arguments: args = {} } = params;
    if (!tools.some(item => item.name === name)) return failure(id, -32602, 'Unknown tool');
    let value;
    let isError = false;
    try {
      value = await operation[name](args, signal);
      check(Buffer.byteLength(JSON.stringify(value)) <= policy.budget.max_bytes, 'LIMIT_EXCEEDED');
    } catch (error) {
      value = { error: error instanceof AnalysisError ? error.code : 'EXECUTION_FAILED' };
      isError = true;
    }
    return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError };
  }

  async function dispatch({ id, method, params = {} }, signal) {
    if (!record(params) || (Object.hasOwn(params, '_meta') && !record(params._meta))) return badParams(id);
    const requested = params._meta?.[prefix + 'protocolVersion'];
    const modern = requested !== undefined;
    if (modern) {
      if (typeof requested !== 'string' || !record(params._meta[prefix + 'clientCapabilities'])) return badParams(id);
      if (requested !== current) return failure(id, -32022, 'Unsupported protocol version', { supported, requested });
    }
    let result;
    if (method === 'tools/call') result = await call(id, params, signal);
    else if (method === 'tools/list') result = { tools, ...(modern && { ttlMs: 300_000, cacheScope: 'public' }) };
    else if (method === 'ping') result = {};
    else if (method === 'server/discover' && modern) {
      result = { supportedVersions: supported, capabilities, instructions, ttlMs: 3_600_000, cacheScope: 'public' };
    } else if (method === 'initialize' && !modern) {
      const { protocolVersion } = params;
      if (typeof protocolVersion !== 'string') return badParams(id);
      result = { protocolVersion: handshakes.includes(protocolVersion) ? protocolVersion : handshakes[0],
        capabilities, serverInfo: info, instructions };
    } else return failure(id, -32601, 'Method not found');
    if (result.error) return result;
    if (modern) result = { resultType: 'complete', ...result, _meta: { [prefix + 'serverInfo']: info } };
    return { jsonrpc: '2.0', id, result };
  }

  return {
    /** Resolve to a response, or to undefined for a notification or a cancelled request. */
    async handle(message) {
      try {
        fields(message, ['jsonrpc', 'method'], ['id', 'params']);
        check(message.jsonrpc === '2.0' && typeof message.method === 'string');
        check(!Object.hasOwn(message, 'id') || requestId(message.id));
      } catch {
        return invalid(null);
      }
      const { id, method, params } = message;
      if (id === undefined) {
        if (method === 'notifications/cancelled') active.get(params?.requestId)?.abort();
        return;
      }
      if (active.has(id)) return invalid(id);
      const controller = new AbortController();
      const { signal } = controller;
      active.set(id, controller);
      let response;
      try {
        response = await dispatch(message, signal);
        return signal.aborted ? undefined : response;
      } finally {
        operation.finishStart(signal, !signal.aborted && response?.result?.isError === false);
        active.delete(id);
      }
    },
    close() {
      for (const controller of active.values()) controller.abort();
      operation.close();
      return runtime.close();
    },
  };
}

// Yield one buffer per line and undefined, once, for a line over the limit.
async function* lines(input) {
  let parts = [];
  let size = 0;
  for await (const chunk of input) {
    let rest = chunk;
    while (rest.length) {
      const end = rest.indexOf(10);
      const part = end < 0 ? rest : rest.subarray(0, end);
      if (size <= lineLimit) {
        size += part.length;
        if (size <= lineLimit) parts.push(part);
        else {
          parts = [];
          yield undefined;
        }
      }
      if (end < 0) break;
      if (size <= lineLimit) yield Buffer.concat(parts);
      parts = [];
      size = 0;
      rest = rest.subarray(end + 1);
    }
  }
  if (size && size <= lineLimit) yield Buffer.concat(parts);
}

/** Exchange newline-delimited messages until the input ends and every accepted request settles. */
export async function serveStdio(session, input, output) {
  const pending = new Set();
  let written = Promise.resolve();
  let broken;
  // A client that went away cannot receive results. Stop reading its requests.
  const lost = error => {
    broken ??= error;
    input.destroy();
  };
  const send = message => {
    written = written.then(async () => {
      if (message && !broken && !output.write(JSON.stringify(message) + '\n')) await once(output, 'drain');
    }).catch(lost);
  };
  output.on('error', lost);
  try {
    for await (const line of lines(input)) {
      await written;
      let message;
      try {
        message = line && JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
      } catch {
        send(failure(null, -32700, 'Parse error'));
        continue;
      }
      if (!line) {
        send(invalid(null));
        continue;
      }
      const work = session.handle(message).catch(() => failure(null, -32603, 'Internal error')).then(response => {
        send(response);
        pending.delete(work);
      });
      pending.add(work);
    }
    await Promise.all(pending);
    await written;
  } catch (error) {
    if (!broken) throw error;
  } finally {
    if (broken) await session.close();
    output.removeListener('error', lost);
  }
}
