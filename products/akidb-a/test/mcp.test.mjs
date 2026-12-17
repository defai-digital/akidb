// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { registerDataset } from 'akidb-a';
import { createMcpSession, serveStdio } from '../src/mcp.mjs';
import { createMcpAnalysisSessions } from '../src/mcp-sessions.mjs';
import { definition, model, policy as basePolicy } from './support/catalog.mjs';

const version = '9.9.9';
const integrity = { valid_source: true, valid_grain: true, valid_relationships: true };
const meta2026 = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
};
const modernMeta = overrides => ({ ...meta2026, ...overrides });
const sessionOf = (read, policy = {}) => createMcpSession({
  policy: { ...basePolicy, dataset: model, ...policy }, read, version,
});
const legacyCall = (id, name, args = {}) => ({
  jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args },
});
const modernCall = (id, name, args = {}) => ({
  jsonrpc: '2.0', id, method: 'tools/call',
  params: { name, arguments: args, _meta: meta2026 },
});
const callTool = (session, name, args, modern = false) => session.handle(modern
  ? modernCall(1, name, args) : legacyCall(1, name, args));
const rawRows = list => list.map(values => ({
  ...integrity, output_rows: BigInt(list.length), level_id: 0n, ...values,
}));
function profileRows() {
  const summary = {
    population_size: 2n, missing: 0n, distinct_values: 2n,
    minimum: 'A', maximum: 'B', p25: null, p50: null, p75: null,
  };
  return [
    { ...integrity, output_rows: 2n, value: 'A', frequency: 1n, ...summary },
    { ...integrity, output_rows: 2n, value: 'B', frequency: 1n },
  ];
}

function richModel() {
  const source = structuredClone(definition);
  source.metrics.restricted_secret = {
    version: 1, aggregation: 'count', unit: 'USD',
    filter: { column: 'status', op: 'eq', value: 'hidden-secret' },
    description: 'Secret metric', synonyms: ['secretalias'],
  };
  source.metrics.derived_metric = {
    version: 1, aggregation: 'derived', unit: 'USD',
    expression: {
      op: 'add', left: { metric: 'sales', version: 3 },
      right: { metric: 'restricted_secret', version: 1 },
    },
    description: 'Derived sales', synonyms: ['combined'],
  };
  source.metrics.cumulative_metric = {
    version: 1, aggregation: 'cumulative', unit: 'USD',
    base: { metric: 'restricted_secret', version: 1 }, window: { to_date: 'month' },
  };
  source.metrics.prior_metric = {
    version: 1, aggregation: 'prior_period', unit: 'USD',
    base: { metric: 'sales', version: 3 }, offset: { unit: 'bucket', count: 1 },
  };
  source.metrics.ratio_metric = {
    version: 1, aggregation: 'ratio', unit: 'ratio',
    numerator: { aggregation: 'count', filter: { column: 'status', op: 'eq', value: 'paid' } },
    denominator: {
      aggregation: 'sum', column: 'amount',
      filter: { column: 'status', op: 'neq', value: 'void' },
    },
  };
  source.dimensions.status = {
    ...source.dimensions.status, description: 'Order status', synonyms: ['state'],
  };
  return registerDataset(source);
}

const rich = richModel();
const richPolicy = {
  metrics: ['orders', 'sales', 'paid', 'derived_metric', 'ratio_metric', 'prior_metric',
    'cumulative_metric'],
  dimensions: ['account', 'status', 'month'],
  profiles: ['account'],
};
const richSession = read => createMcpSession({
  policy: { ...basePolicy, dataset: rich, ...richPolicy }, read, version,
});
function collector() {
  const output = [];
  const writer = new Writable({ highWaterMark: 1, decodeStrings: false,
    write(line, _, done) { output.push(line); setImmediate(done); } });
  return { output, writer };
}
const smartRead = async sql => {
  if (sql.includes('population_size')) return profileRows();
  if (sql.includes('FROM population GROUP BY')) {
    return rawRows([{ d0: 'A', m0_0: '1' }]);
  }
  return rawRows([{ m0_0: '1' }]);
};

test('legacy protocol negotiates versions and keeps modern fields out of results', async () => {
  const session = sessionOf(async () => rawRows([{ m0_0: '5' }]));
  try {
    const init = await session.handle({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: {
        protocolVersion: '2025-06-18', capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      },
    });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.deepEqual(init.result.capabilities, { tools: {} });
    assert.deepEqual(init.result.serverInfo, { name: 'akidb-a', version });
    assert.match(init.result.instructions, /list_metrics/);
    const fallback = await session.handle({
      jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' },
    });
    assert.equal(fallback.result.protocolVersion, '2025-11-25');
    const noVersion = await session.handle({
      jsonrpc: '2.0', id: 3, method: 'initialize', params: {},
    });
    assert.equal(noVersion.error.code, -32602);
    assert.equal(await session.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      undefined);
    const ping = await session.handle({ jsonrpc: '2.0', id: 4, method: 'ping' });
    assert.deepEqual(ping.result, {});
    const list = await session.handle({ jsonrpc: '2.0', id: 5, method: 'tools/list' });
    assert.deepEqual(Object.keys(list.result), ['tools']);
    const call = await session.handle(legacyCall(6, 'list_metrics'));
    assert.equal(call.result.isError, false);
    assert.equal(call.result.structuredContent.dataset, 'orders');
    assert.deepEqual(JSON.parse(call.result.content[0].text), call.result.structuredContent);
    for (const response of [init, fallback, ping, list, call]) {
      const text = JSON.stringify(response);
      assert.equal(text.includes('resultType'), false);
      assert.equal(text.includes('cacheScope'), false);
      assert.equal(text.includes('io.modelcontextprotocol/serverInfo'), false);
    }
  } finally {
    await session.close();
  }
});

test('modern protocol requires _meta, supports discover and reports unsupported versions', async () => {
  const session = sessionOf(async () => rawRows([{ m0_0: '5' }]));
  try {
    const discover = await session.handle({
      jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: meta2026 },
    });
    assert.equal(discover.result.resultType, 'complete');
    assert.equal(discover.result.supportedVersions.includes('2026-07-28'), true);
    assert.deepEqual(discover.result.capabilities, { tools: {} });
    assert.equal(typeof discover.result.ttlMs, 'number');
    assert.equal(discover.result.cacheScope, 'public');
    assert.deepEqual(discover.result._meta['io.modelcontextprotocol/serverInfo'],
      { name: 'akidb-a', version });
    assert.match(discover.result.instructions, /list_metrics/);
    const list = await session.handle({
      jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: meta2026 },
    });
    assert.equal(list.result.resultType, 'complete');
    assert.equal(typeof list.result.ttlMs, 'number');
    assert.equal(list.result.cacheScope, 'public');
    const call = await session.handle(modernCall(3, 'list_metrics'));
    assert.equal(call.result.resultType, 'complete');
    assert.equal(call.result.structuredContent.dataset, 'orders');
    assert.deepEqual(JSON.parse(call.result.content[0].text), call.result.structuredContent);
    const ping = await session.handle({
      jsonrpc: '2.0', id: 4, method: 'ping', params: { _meta: meta2026 },
    });
    assert.equal(ping.result.resultType, 'complete');
    const missing = await session.handle({
      jsonrpc: '2.0', id: 5, method: 'server/discover',
      params: { _meta: modernMeta({ 'io.modelcontextprotocol/clientCapabilities': undefined }) },
    });
    assert.equal(missing.error.code, -32602);
    const noCapabilities = await session.handle({
      jsonrpc: '2.0', id: 6, method: 'server/discover',
      params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } },
    });
    assert.equal(noCapabilities.error.code, -32602);
    const unsupported = await session.handle({
      jsonrpc: '2.0', id: 7, method: 'server/discover',
      params: { _meta: modernMeta({ 'io.modelcontextprotocol/protocolVersion': '2099-01-01' }) },
    });
    assert.equal(unsupported.error.code, -32022);
    assert.equal(unsupported.error.data.requested, '2099-01-01');
    assert.equal(unsupported.error.data.supported.includes('2026-07-28'), true);
  } finally {
    await session.close();
  }
});

test('invalid envelopes, batches, methods, tools and duplicate ids are protocol errors', async () => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const read = async () => {
    started.resolve();
    await gate.promise;
    return rawRows([{ m0_0: '1' }]);
  };
  const session = sessionOf(read);
  try {
    const batch = await session.handle([{ jsonrpc: '2.0', id: 1, method: 'ping' }]);
    assert.equal(batch.error.code, -32600);
    assert.equal(batch.id, null);
    const unknown = await session.handle({ jsonrpc: '2.0', id: 2, method: 'missing/method' });
    assert.equal(unknown.error.code, -32601);
    const modernUnknown = await session.handle({
      jsonrpc: '2.0', id: 3, method: 'missing/method', params: { _meta: meta2026 },
    });
    assert.equal(modernUnknown.error.code, -32601);
    const unknownTool = await session.handle(legacyCall(4, 'secret_tool'));
    assert.equal(unknownTool.error.code, -32602);
    assert.equal(JSON.stringify(unknownTool).includes('secret_tool'), false);
    const first = session.handle(legacyCall(5, 'query_metrics', { metrics: ['orders'] }));
    await started.promise;
    const duplicate = await session.handle({ jsonrpc: '2.0', id: 5, method: 'ping' });
    assert.equal(duplicate.error.code, -32600);
    gate.resolve();
    const finished = await first;
    assert.equal(finished.result.isError, false);
  } finally {
    gate.resolve();
    await session.close();
  }
});

test('query_metrics and profile_dimension use defaults and return SDK results unchanged', async () => {
  const calls = [];
  const read = async (sql, bindings) => {
    calls.push({ sql, bindings });
    if (sql.includes('population_size')) return profileRows();
    return rawRows([{ d0: 'West', m0_0: '3', m1_0: '12.50' }]);
  };
  const session = sessionOf(read);
  try {
    const query = await session.handle(legacyCall(1, 'query_metrics', {
      metrics: ['orders', 'sales'], group_by: ['region'],
      filters: [{ dimension: 'status', op: 'eq', value: 'paid' }],
      period: { start: '2026-11-01', end_exclusive: '2026-12-01' },
      budget: { max_rows: 10 },
    }));
    assert.equal(query.result.isError, false);
    const value = query.result.structuredContent;
    assert.deepEqual(value.rows, [{ region: 'West', orders: '3', sales: '12.50' }]);
    assert.deepEqual(value.plan.budget, { max_rows: 10, timeout_ms: 5000 });
    assert.deepEqual(value.plan.filters, [{ dimension: 'status', op: 'eq' }]);
    assert.deepEqual(value.plan.period, {
      start: '2026-11-01', end_exclusive: '2026-12-01', timezone: 'UTC',
    });
    assert.equal(value.source.snapshot_id, 'nov-7');
    const text = JSON.stringify(value);
    assert.equal(text.includes('cedar'), false);
    assert.equal(text.includes('paid'), false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].bindings.at(-1), 11n);
    assert.equal(calls[0].bindings.includes('paid'), true);
    const defaults = await session.handle(legacyCall(2, 'query_metrics', {
      metrics: ['orders'],
    }));
    assert.equal(defaults.result.isError, false);
    assert.deepEqual(defaults.result.structuredContent.plan.budget,
      { max_rows: basePolicy.budget.max_rows, timeout_ms: basePolicy.budget.timeout_ms });
    assert.deepEqual(defaults.result.structuredContent.rows, [{ orders: '3' }]);
    const over = await session.handle(legacyCall(3, 'query_metrics', {
      metrics: ['orders'], budget: { max_rows: 10001 },
    }));
    assert.equal(over.result.isError, true);
    assert.deepEqual(over.result.structuredContent, { error: 'LIMIT_EXCEEDED' });
    const profile = await session.handle(legacyCall(4, 'profile_dimension', {
      dimension: 'account', period: { start: '2026-11-01', end_exclusive: '2026-12-01' },
    }));
    assert.equal(profile.result.isError, false);
    const distribution = profile.result.structuredContent;
    assert.equal(distribution.profile.field, 'account');
    assert.equal(distribution.profile.row_count, '2');
    assert.deepEqual(distribution.rows, [
      { value: 'A', frequency: '1' }, { value: 'B', frequency: '1' },
    ]);
    assert.equal(distribution.plan.period.timezone, 'UTC');
    assert.deepEqual(distribution.plan.budget,
      { max_rows: basePolicy.budget.max_rows, timeout_ms: basePolicy.budget.timeout_ms });
  } finally {
    await session.close();
  }
});

test('compare_periods merges exact decimal changes and previous-only groups', async () => {
  const currentRows = rawRows([
    { d0: 'A', m0_0: '9007199254740993.01', m1_0: '3' },
    { d0: 'B', m0_0: '10.01', m1_0: '2' },
  ]);
  const previousRows = rawRows([
    { d0: 'A', m0_0: '9007199254740992.12', m1_0: '2' },
    { d0: 'B', m0_0: '10.00', m1_0: '3' },
    { d0: 'C', m0_0: '5.00', m1_0: '1' },
  ]);
  const read = async (sql, bindings) =>
    (bindings.includes('2026-10-01') ? previousRows : currentRows);
  const session = sessionOf(read);
  try {
    const response = await session.handle(legacyCall(1, 'compare_periods', {
      metrics: ['sales', 'orders'], group_by: ['account'],
      current: { start: '2026-11-01', end_exclusive: '2026-12-01' },
      previous: { start: '2026-10-01', end_exclusive: '2026-11-01' },
    }));
    assert.equal(response.result.isError, false);
    const result = response.result.structuredContent;
    assert.equal(result.source.snapshot_id, 'nov-7');
    assert.equal(result.plans.current.period.start, '2026-11-01');
    assert.equal(result.plans.previous.period.start, '2026-10-01');
    assert.equal(result.schema.some(item => item.name === 'sales'), true);
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(result.rows.map(row => row.account), ['A', 'B', 'C']);
    assert.deepEqual(result.rows[0], {
      account: 'A',
      metrics: {
        sales: {
          current: '9007199254740993.01', previous: '9007199254740992.12',
          difference: '0.89', relative_change: '0.00000000',
        },
        orders: {
          current: '3', previous: '2', difference: '1', relative_change: '0.50000000',
        },
      },
    });
    assert.deepEqual(result.rows[1].metrics.sales, {
      current: '10.01', previous: '10.00', difference: '0.01', relative_change: '0.00100000',
    });
    assert.equal(result.rows[1].metrics.orders.relative_change, '-0.33333333');
    assert.deepEqual(result.rows[2], {
      account: 'C',
      metrics: {
        sales: { current: null, previous: '5.00', difference: null, relative_change: null },
        orders: {
          current: '0', previous: '1', difference: '-1', relative_change: '-1.00000000',
        },
      },
    });
  } finally {
    await session.close();
  }
});

test('explain_change reconciles counted and summed cells with zero and null handling', async () => {
  const currentGroups = rawRows([{ d0: 'A', m0_0: '5' }, { d0: 'B', m0_0: '2' }]);
  const currentTotal = rawRows([{ m0_0: '7' }]);
  const previousGroups = rawRows([{ d0: 'A', m0_0: '3' }, { d0: 'D', m0_0: '1' }]);
  const previousTotal = rawRows([{ m0_0: '4' }]);
  const read = async (sql, bindings) => {
    const grouped = sql.includes('FROM population GROUP BY');
    const current = !bindings.includes('2026-10-01');
    if (grouped) return current ? currentGroups : previousGroups;
    return current ? currentTotal : previousTotal;
  };
  const session = sessionOf(read);
  try {
    const countResponse = await session.handle(legacyCall(1, 'explain_change', {
      metric: 'orders', dimensions: ['account'],
      current: { start: '2026-11-01', end_exclusive: '2026-12-01' },
      previous: { start: '2026-10-01', end_exclusive: '2026-11-01' },
    }));
    assert.equal(countResponse.result.isError, false);
    const counted = countResponse.result.structuredContent;
    assert.equal(counted.aggregation, 'count');
    assert.equal(counted.scale, 0);
    assert.equal(counted.before_total, '4');
    assert.equal(counted.after_total, '7');
    assert.equal(counted.difference, '3');
    assert.equal(counted.source.snapshot_id, 'nov-7');
    assert.deepEqual(counted.warnings, []);
    assert.deepEqual(counted.contributions, [
      { key: ['A'], before: '3', after: '5', difference: '2' },
      { key: ['B'], before: '0', after: '2', difference: '2' },
      { key: ['D'], before: '1', after: '0', difference: '-1' },
    ]);
  } finally {
    await session.close();
  }
  const sumCurrentGroups = rawRows([{ d0: 'A', m0_0: '10.00' }, { d0: 'B', m0_0: null }]);
  const sumCurrentTotal = rawRows([{ m0_0: '10.00' }]);
  const sumPreviousGroups = rawRows([{ d0: 'A', m0_0: '4.00' }, { d0: 'C', m0_0: '2.00' }]);
  const sumPreviousTotal = rawRows([{ m0_0: '6.00' }]);
  const sumRead = async (sql, bindings) => {
    const grouped = sql.includes('FROM population GROUP BY');
    const current = !bindings.includes('2026-10-01');
    if (grouped) return current ? sumCurrentGroups : sumPreviousGroups;
    return current ? sumCurrentTotal : sumPreviousTotal;
  };
  const sumSession = sessionOf(sumRead);
  try {
    const response = await sumSession.handle(legacyCall(1, 'explain_change', {
      metric: 'sales', dimensions: ['account'],
      current: { start: '2026-11-01', end_exclusive: '2026-12-01' },
      previous: { start: '2026-10-01', end_exclusive: '2026-11-01' },
    }));
    assert.equal(response.result.isError, false);
    const summed = response.result.structuredContent;
    assert.equal(summed.aggregation, 'sum');
    assert.equal(summed.scale, 2);
    assert.equal(summed.before_total, '6.00');
    assert.equal(summed.after_total, '10.00');
    assert.equal(summed.difference, '4.00');
    assert.deepEqual(summed.warnings, ['NULL_AS_ZERO']);
    assert.deepEqual(summed.contributions, [
      { key: ['A'], before: '4.00', after: '10.00', difference: '6.00' },
      { key: ['B'], before: '0.00', after: '0.00', difference: '0.00' },
      { key: ['C'], before: '2.00', after: '0.00', difference: '-2.00' },
    ]);
    const unsupported = await sumSession.handle(legacyCall(2, 'explain_change', {
      metric: 'average', dimensions: ['account'],
      current: { start: '2026-11-01', end_exclusive: '2026-12-01' },
      previous: { start: '2026-10-01', end_exclusive: '2026-11-01' },
    }));
    assert.equal(unsupported.result.isError, true);
    assert.deepEqual(unsupported.result.structuredContent, { error: 'UNSUPPORTED_METRIC' });
  } finally {
    await sumSession.close();
  }
});

test('list_metrics and explain_metric expose permitted metadata and redact inputs', async () => {
  const session = richSession(smartRead);
  try {
    const listResponse = await session.handle(legacyCall(1, 'list_metrics'));
    assert.equal(listResponse.result.isError, false);
    const listed = listResponse.result.structuredContent;
    assert.equal(listed.dataset, 'orders');
    assert.deepEqual(listed.snapshot, basePolicy.snapshot);
    assert.equal(listed.time_field, 'placed_at');
    assert.deepEqual(listed.limits, {
      max_rows: basePolicy.budget.max_rows, timeout_ms: basePolicy.budget.timeout_ms,
    });
    assert.equal(listed.metrics.some(metric => metric.name === 'restricted_secret'), false);
    assert.equal(listed.dimensions.some(dimension => dimension.name === 'region'), false);
    const derived = listed.metrics.find(metric => metric.name === 'derived_metric');
    assert.equal(derived.description, 'Derived sales');
    assert.deepEqual(derived.synonyms, ['combined']);
    const status = listed.dimensions.find(dimension => dimension.name === 'status');
    assert.equal(status.profile, false);
    assert.equal(status.description, 'Order status');
    assert.deepEqual(status.synonyms, ['state']);
    const account = listed.dimensions.find(dimension => dimension.name === 'account');
    assert.equal(account.profile, true);
    const tools = await session.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const toolList = JSON.stringify(tools.result);
    assert.equal(toolList.includes('Derived sales'), false);
    assert.equal(toolList.includes('Order status'), false);
    assert.equal(toolList.includes('combined'), false);
    const init = await session.handle({
      jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: '2025-11-25' },
    });
    assert.match(init.result.instructions, /list_metrics/);
    assert.match(init.result.instructions, /decimal/i);
    assert.match(init.result.instructions, /warnings/i);
    assert.equal(JSON.stringify(init.result).includes('Derived sales'), false);
    const derivedResponse = await callTool(session, 'explain_metric', { metric: 'derived_metric' });
    const definition = derivedResponse.result.structuredContent;
    assert.deepEqual(definition.expression.left, { metric: 'sales', version: 3 });
    assert.deepEqual(definition.expression.right, { restricted: true });
    assert.deepEqual(definition.grain, rich.grain);
    assert.equal(definition.time_field, 'placed_at');
    assert.equal(JSON.stringify(derivedResponse).includes('restricted_secret'), false);
    const cumulative = await callTool(session, 'explain_metric', { metric: 'cumulative_metric' });
    assert.deepEqual(cumulative.result.structuredContent.base, { restricted: true });
    assert.deepEqual(cumulative.result.structuredContent.window, { to_date: 'month' });
    const prior = await callTool(session, 'explain_metric', { metric: 'prior_metric' });
    assert.deepEqual(prior.result.structuredContent.base, { metric: 'sales', version: 3 });
    const paid = await callTool(session, 'explain_metric', { metric: 'paid' });
    assert.deepEqual(paid.result.structuredContent.filter, { column: 'status', op: 'eq' });
    const ratio = await callTool(session, 'explain_metric', { metric: 'ratio_metric' });
    assert.deepEqual(ratio.result.structuredContent.numerator.filter,
      { column: 'status', op: 'eq' });
    assert.deepEqual(ratio.result.structuredContent.denominator.filter,
      { column: 'status', op: 'neq' });
    assert.equal(JSON.stringify(ratio).includes('"paid"'), false);
    assert.equal(JSON.stringify(ratio).includes('"void"'), false);
  } finally {
    await session.close();
  }
});

test('restricted names return identical errors before calling the SDK', async () => {
  let reads = 0;
  const session = richSession(async sql => {
    reads++;
    return smartRead(sql);
  });
  try {
    const metricErrors = [];
    for (const metric of ['restricted_secret', 'missing_metric']) {
      const response = await callTool(session, 'explain_metric', { metric });
      assert.equal(response.result.isError, true);
      assert.deepEqual(response.result.structuredContent, { error: 'UNKNOWN_METRIC' });
      assert.equal(JSON.stringify(response).includes(metric), false);
      metricErrors.push(response.result);
    }
    assert.deepEqual(metricErrors[0], metricErrors[1]);
    const period = { start: '2026-11-01', end_exclusive: '2026-12-01' };
    const previous = { start: '2026-10-01', end_exclusive: '2026-11-01' };
    const dimensionCalls = [
      ['query_metrics', { metrics: ['orders'], group_by: ['region'] }],
      ['query_metrics', { metrics: ['orders'], group_by: ['missing_dim'] }],
      ['query_metrics', { metrics: ['orders'],
        filters: [{ dimension: 'region', op: 'is_null' }] }],
      ['query_metrics', { metrics: ['orders'],
        filters: [{ dimension: 'missing_dim', op: 'is_null' }] }],
      ['profile_dimension', { dimension: 'status' }],
      ['profile_dimension', { dimension: 'missing_dim' }],
      ['explain_change', { metric: 'orders', dimensions: ['region'], current: period,
        previous }],
      ['explain_change', { metric: 'orders', dimensions: ['missing_dim'], current: period,
        previous }],
    ];
    const dimensionErrors = [];
    for (const [name, args] of dimensionCalls) {
      const response = await callTool(session, name, args);
      assert.equal(response.result.isError, true);
      assert.deepEqual(response.result.structuredContent, { error: 'UNKNOWN_DIMENSION' });
      const serialized = JSON.stringify(response);
      assert.equal(serialized.includes('region'), false);
      assert.equal(serialized.includes('missing_dim'), false);
      dimensionErrors.push(response.result);
    }
    for (const item of dimensionErrors) assert.deepEqual(item, dimensionErrors[0]);
    const metricRestricted = await callTool(session, 'query_metrics', {
      metrics: ['restricted_secret'],
    });
    assert.deepEqual(metricRestricted.result.structuredContent, { error: 'UNKNOWN_METRIC' });
    const profileRestricted = await callTool(session, 'profile_dimension', {
      dimension: 'region',
    });
    assert.deepEqual(profileRestricted.result.structuredContent, { error: 'UNKNOWN_DIMENSION' });
    const changeRestricted = await callTool(session, 'explain_change', {
      metric: 'restricted_secret', dimensions: ['account'], current: period, previous,
    });
    assert.deepEqual(changeRestricted.result.structuredContent, { error: 'UNKNOWN_METRIC' });
    assert.equal(reads, 0);
  } finally {
    await session.close();
  }
});

test('successful tool outputs leak no restricted names, filter values or workspace id', async () => {
  const session = richSession(smartRead);
  try {
    const period = { start: '2026-11-01', end_exclusive: '2026-12-01' };
    const previous = { start: '2026-10-01', end_exclusive: '2026-11-01' };
    const responses = [
      await session.handle(legacyCall(1, 'list_metrics')),
      await session.handle(legacyCall(2, 'explain_metric', { metric: 'derived_metric' })),
      await session.handle(legacyCall(3, 'query_metrics', {
        metrics: ['orders'], group_by: ['account'],
        filters: [{ dimension: 'status', op: 'eq', value: 'hidden-secret' }],
      })),
      await session.handle(legacyCall(4, 'profile_dimension', { dimension: 'account' })),
      await session.handle(legacyCall(5, 'compare_periods', {
        metrics: ['orders'], group_by: ['account'], current: period, previous,
      })),
      await session.handle(legacyCall(6, 'explain_change', {
        metric: 'orders', dimensions: ['account'], current: period, previous,
      })),
    ];
    for (const response of responses) assert.equal(response.result.isError, false);
    const text = JSON.stringify(responses);
    for (const secret of ['restricted_secret', 'hidden-secret', 'secretalias', 'region', 'cedar']) {
      assert.equal(text.includes(secret), false, secret);
    }
  } finally {
    await session.close();
  }
});

test('closed tool surface rejects sql, path, workspace and prototype fields', async () => {
  let reads = 0;
  const session = sessionOf(async () => {
    reads++;
    return rawRows([{ m0_0: '1' }]);
  });
  try {
    const period = { start: '2026-11-01', end_exclusive: '2026-12-01' };
    const previous = { start: '2026-10-01', end_exclusive: '2026-11-01' };
    const invalid = [
      ['query_metrics', { metrics: ['orders'], sql: 'SELECT 1' }],
      ['query_metrics', { metrics: ['orders'], path: '/tmp/x' }],
      ['query_metrics', { metrics: ['orders'], workspace_id: 'foreign' }],
      ['query_metrics', { metrics: ['orders'], dataset: 'orders' }],
      ['profile_dimension', { dimension: 'account', sql: 'SELECT 1' }],
      ['compare_periods', { metrics: ['orders'], current: period, previous, path: 'x' }],
      ['explain_change', { metric: 'orders', dimensions: ['account'], current: period,
        previous, sql: 'x' }],
      ['explain_metric', { metric: 'orders', workspace: 'x' }],
      ['list_metrics', { sql: 'SELECT 1' }],
    ];
    for (const [name, args] of invalid) {
      const response = await callTool(session, name, args);
      assert.equal(response.result.isError, true, name);
      assert.deepEqual(response.result.structuredContent, { error: 'INVALID_REQUEST' });
      assert.equal(response.result.content[0].text, JSON.stringify({ error: 'INVALID_REQUEST' }));
    }
    const proto = JSON.parse('{"metrics":["orders"],"__proto__":{"polluted":true}}');
    const protoResponse = await callTool(session, 'query_metrics', proto);
    assert.deepEqual(protoResponse.result.structuredContent, { error: 'INVALID_REQUEST' });
    assert.equal({}.polluted, undefined);
    const nested = JSON.parse(
      '{"metrics":["orders"],"filters":[{"dimension":"status","op":"eq","__proto__":{}}]}');
    const nestedResponse = await callTool(session, 'query_metrics', nested);
    assert.deepEqual(nestedResponse.result.structuredContent, { error: 'INVALID_REQUEST' });
    const wrongType = await callTool(session, 'query_metrics', { metrics: 'orders' });
    assert.deepEqual(wrongType.result.structuredContent, { error: 'INVALID_REQUEST' });
    assert.equal(reads, 0);
    const list = await session.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tools = list.result.tools;
    assert.deepEqual(tools.map(item => item.name), [
      'list_metrics', 'explain_metric', 'query_metrics',
      'profile_dimension', 'compare_periods', 'explain_change', 'diagnose_change', 'discover_anomaly',
      'start_analysis', 'get_analysis_status', 'get_analysis_result', 'cancel_analysis', 'get_analysis_evidence',
      'replay_analysis',
    ]);
    const forbidden = ['sql', 'path', 'workspace_id', 'workspace', 'dataset', 'version', 'mode', 'retain_for_replay'];
    const checkSchema = (schema, start = false) => {
      if (schema.oneOf) {
        for (const branch of schema.oneOf) checkSchema(branch, start);
        return;
      }
      if (schema.type === 'object') assert.equal(schema.additionalProperties, false);
      for (const [key, child] of Object.entries(schema.properties ?? {})) {
        if (!start || key !== 'dataset') assert.equal(forbidden.includes(key), false, key);
        checkSchema(child);
      }
      if (schema.items) checkSchema(schema.items);
    };
    for (const item of tools) {
      assert.equal(item.annotations.readOnlyHint, !['start_analysis', 'cancel_analysis', 'replay_analysis'].includes(item.name));
      checkSchema(item.inputSchema, item.name === 'start_analysis');
    }
    const replay = tools.find(item => item.name === 'replay_analysis');
    assert.deepEqual(replay.inputSchema, {
      type: 'object', properties: { session_id: { type: 'string' } }, required: ['session_id'], additionalProperties: false,
    });
    assert.deepEqual(replay.annotations, {
      readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
    });
  } finally {
    await session.close();
  }
});

test('the reads of one comparison share its time budget', async () => {
  const period = { current: { start: '2026-11-01', end_exclusive: '2026-12-01' },
    previous: { start: '2026-10-01', end_exclusive: '2026-11-01' } };
  for (const [name, args, reads] of [['compare_periods', { metrics: ['orders'] }, 2],
    ['explain_change', { metric: 'orders', dimensions: ['account'] }, 4]]) {
    for (const [delay, timeout_ms] of [[0, 5000], [400, 600]]) {
      let count = 0;
      const session = sessionOf(async (...read) => {
        count++;
        await new Promise(resolve => setTimeout(resolve, delay));
        return smartRead(...read);
      });
      try {
        const ask = async budget => (await session.handle(legacyCall(1, name, { ...args, ...period, budget }))).result;
        const { structuredContent: value } = await ask({ timeout_ms });
        if (delay) {
          assert.deepEqual(value, { error: 'TIMEOUT' });
          assert.equal(count, 2);
        } else {
          assert.equal(count, reads);
          for (const plan of Object.values(value.plans)) assert.equal(plan.budget.timeout_ms, timeout_ms);
          for (const bad of ['x', '5000', 0, -1, 1.5, null]) {
            assert.deepEqual((await ask({ timeout_ms: bad })).structuredContent, { error: 'INVALID_REQUEST' }, String(bad));
          }
          assert.equal(count, reads);
        }
      } finally {
        await session.close();
      }
    }
  }
});

test('cancellation aborts an in-flight tool request and sends no response', async () => {
  const started = Promise.withResolvers();
  const session = sessionOf(async (sql, bindings, signal) => {
    started.resolve(signal);
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('aborted'));
        return;
      }
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  });
  try {
    const request = session.handle(legacyCall(1, 'query_metrics', { metrics: ['orders'] }));
    const signal = await started.promise;
    assert.equal(signal.aborted, false);
    const cancelled = await session.handle({
      jsonrpc: '2.0', method: 'notifications/cancelled',
      params: { requestId: 1, reason: 'stop' },
    });
    assert.equal(cancelled, undefined);
    assert.equal(await request, undefined);
    assert.equal(signal.aborted, true);
  } finally {
    await session.close();
  }
});

test('stdio handles requests concurrently so cancellation can arrive', async () => {
  const started = Promise.withResolvers();
  const session = sessionOf(async (sql, bindings, signal) => {
    started.resolve();
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('aborted'));
        return;
      }
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  });
  async function* input() {
    yield Buffer.from(JSON.stringify(legacyCall(1, 'query_metrics', { metrics: ['orders'] })) +
      '\n');
    await started.promise;
    yield Buffer.from(JSON.stringify({
      jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 },
    }) + '\n');
    yield Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n');
  }
  const { output, writer } = collector();
  try {
    await serveStdio(session, Readable.from(input()), writer);
    const parsed = output.map(line => JSON.parse(line));
    assert.deepEqual(parsed.map(item => item.id), [2]);
    assert.deepEqual(parsed[0].result, {});
  } finally {
    await session.close();
  }
});

test('runtime host enforces one active request and sixteen queued requests', async () => {
  const gate = Promise.withResolvers();
  let active = 0;
  let peak = 0;
  let reads = 0;
  const session = sessionOf(async () => {
    reads++;
    active++;
    peak = Math.max(peak, active);
    await gate.promise;
    active--;
    return rawRows([{ m0_0: '1' }]);
  });
  try {
    const requests = [];
    for (let id = 1; id <= 17; id++) {
      requests.push(session.handle(legacyCall(id, 'query_metrics', { metrics: ['orders'] })));
    }
    const refused = await session.handle(
      legacyCall(18, 'query_metrics', { metrics: ['orders'] }));
    assert.equal(refused.result.isError, true);
    assert.deepEqual(refused.result.structuredContent, { error: 'OWNER_BUSY' });
    gate.resolve();
    const responses = await Promise.all(requests);
    for (const response of responses) {
      assert.equal(response.result.isError, false);
      assert.deepEqual(response.result.structuredContent.rows, [{ orders: '1' }]);
    }
    assert.equal(peak, 1);
    assert.equal(reads, 17);
  } finally {
    gate.resolve();
    await session.close();
  }
});

test('stdio bounds oversized lines and reports malformed or split UTF-8 input', async () => {
  const session = sessionOf(async () => rawRows([{ m0_0: '1' }]));
  try {
    const ping = id => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }) + '\n';
    const malformed = Buffer.from('{bad\n', 'utf8');
    const invalidUtf8 = Buffer.from([0xff, 0x0a]);
    const unicode = Buffer.from(JSON.stringify({
      jsonrpc: '2.0', id: '授權', method: 'ping',
    }) + '\n', 'utf8');
    let cut = 0;
    while (unicode[cut] < 0x80) cut++;
    cut += 1;
    const chunks = [
      malformed,
      invalidUtf8,
      Buffer.from('x'.repeat(70_000), 'utf8'),
      Buffer.from('\n', 'utf8'),
      unicode.subarray(0, cut),
      unicode.subarray(cut),
      Buffer.from(ping(3), 'utf8'),
    ];
    const { output, writer } = collector();
    await serveStdio(session, Readable.from(chunks), writer);
    assert.equal(output.every(line => line.endsWith('\n')), true);
    const parsed = output.map(line => JSON.parse(line));
    const errors = parsed.filter(item => item.error);
    assert.deepEqual(errors.map(item => item.error.code), [-32700, -32700, -32600]);
    for (const error of errors) assert.equal(error.id, null);
    const pings = parsed.filter(item => item.id !== null && item.id !== undefined);
    assert.deepEqual(pings.map(item => item.id), ['授權', 3]);
    assert.deepEqual(pings[0].result, {});
    assert.deepEqual(pings[1].result, {});
    assert.equal(parsed.length, 5);
  } finally {
    await session.close();
  }
});

const sessionStart = {
  goal: 'diagnose_change', dataset: 'orders', metric: 'sales', allowed_dimensions: [],
  period: { start: '2026-11-01', end_exclusive: '2026-12-01' },
  baseline_period: { start: '2026-10-01', end_exclusive: '2026-11-01' },
};
const sessionCoverage = { snapshot: { ...basePolicy.snapshot,
  coverage: { start: sessionStart.baseline_period.start, end_exclusive: sessionStart.period.end_exclusive } } };

const payload = async (server, name, args) => (await callTool(server, name, args)).result.structuredContent;
async function waitAnalysis(server, session_id) {
  for (let count = 0; count < 200; count++) {
    const value = await payload(server, 'get_analysis_result', { session_id });
    if (['completed', 'partial', 'failed', 'cancelled'].includes(value.status)) return value;
    await sleep(5);
  }
  assert.fail('analysis did not settle');
}

test('MCP keeps draft results private and serves only the local session evidence metadata', async () => {
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let reads = 0;
  const server = sessionOf(async (_sql, bindings) => {
    reads++;
    entered.resolve();
    if (reads === 1) await gate.promise;
    return rawRows([{ m0_0: bindings.includes(sessionStart.period.end_exclusive) ? '5.00' : '1.00' }]);
  }, sessionCoverage);
  const other = sessionOf(() => assert.fail('another server must not read'));
  try {
    const start = await payload(server, 'start_analysis', sessionStart);
    const { session_id } = start;
    assert.equal(typeof session_id, 'string');
    await entered.promise;
    const pending = await payload(server, 'get_analysis_status', { session_id });
    assert.equal(pending.status, 'running');
    const draft = await payload(server, 'get_analysis_result', { session_id });
    assert.equal(draft.session_id, session_id);
    assert.equal(draft.status, pending.status);
    assert.equal(draft.budget_usage.queries, pending.budget_usage.queries);
    assert.equal(Object.hasOwn(draft, 'result'), false);
    assert.deepEqual(await payload(server, 'get_analysis_evidence', { session_id, evidence_id: 'attempt' }),
      { error: 'UNKNOWN_EVIDENCE' });
    assert.deepEqual(await payload(server, 'replay_analysis', { session_id }), { error: 'REPLAY_UNAVAILABLE' });
    assert.deepEqual(await payload(other, 'get_analysis_result', { session_id }), { error: 'UNKNOWN_SESSION' });
    assert.deepEqual(await payload(other, 'replay_analysis', { session_id }), { error: 'REPLAY_UNAVAILABLE' });
    assert.deepEqual(await payload(server, 'start_analysis', sessionStart), { error: 'OWNER_BUSY' });
    gate.resolve();
    const finished = await waitAnalysis(server, session_id);
    assert.equal(finished.status, 'completed');
    assert.equal(finished.result.outcome, 'verified');
    assert.equal(finished.result.claims[0].delta, '4.00');
    assert.deepEqual(await payload(server, 'replay_analysis', { session_id, retain_for_replay: true }),
      { error: 'INVALID_REQUEST' });
    assert.deepEqual(await payload(server, 'replay_analysis', { session_id }), { error: 'REPLAY_UNAVAILABLE' });
    const evidence = finished.result.evidence[0];
    assert.deepEqual(await payload(server, 'get_analysis_evidence', { session_id, evidence_id: evidence.evidence_id }),
      { session_id, evidence });
    assert.doesNotMatch(JSON.stringify(evidence), /SELECT|bindings|ratio_components/);
    assert.equal(Object.hasOwn(await payload(server, 'get_analysis_status', { session_id }), 'result'), false);
    assert.equal((await payload(server, 'cancel_analysis', { session_id })).status, 'completed');
    assert.equal(reads, 2);
  } finally {
    gate.resolve();
    await Promise.all([server.close(), other.close()]);
  }
});

test('MCP reauthorizes published evidence and replay against the current row scope', async () => {
  const policy = { ...basePolicy, dataset: model, ...sessionCoverage, retain_for_replay: true };
  let reads = 0;
  const server = createMcpSession({ policy, version, read: async (_sql, bindings) => {
    reads++;
    return rawRows([{ m0_0: bindings.includes(sessionStart.period.end_exclusive) ? '5.00' : '1.00' }]);
  } });
  try {
    const { session_id } = await payload(server, 'start_analysis', sessionStart);
    const original = await waitAnalysis(server, session_id);
    assert.equal(original.status, 'completed');
    const [evidence] = original.result.evidence;
    const reference = { session_id, evidence_id: evidence.evidence_id };
    assert.deepEqual(await payload(server, 'get_analysis_evidence', reference), { session_id, evidence });
    policy.constraints = [{ column: 'visible', op: 'eq', value: 'false' }];
    assert.deepEqual(await payload(server, 'get_analysis_evidence', reference), { error: 'ACCESS_DENIED' });
    assert.deepEqual(await payload(server, 'replay_analysis', { session_id }), { error: 'ACCESS_DENIED' });
    assert.equal(reads, 2);
  } finally {
    await server.close();
  }
});

test('cancel an unpublished start and then cancel a detached analysis', async () => {
  const entered = Promise.withResolvers();
  let reads = 0;
  const server = sessionOf(async (_sql, _bindings, signal) => {
    reads++;
    entered.resolve(signal);
    return new Promise((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }, sessionCoverage);
  try {
    const pending = server.handle(legacyCall(1, 'start_analysis', sessionStart));
    await server.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
    assert.equal(await pending, undefined);
    assert.equal(reads, 0);
    const start = await payload(server, 'start_analysis', sessionStart);
    const signal = await entered.promise;
    const id = { session_id: start.session_id };
    await payload(server, 'cancel_analysis', id);
    const terminal = await waitAnalysis(server, id.session_id);
    assert.equal(terminal.error, 'CANCELLED');
    assert.equal(terminal.status, 'cancelled');
    assert.equal(Object.hasOwn(terminal, 'result'), false);
    assert.equal(signal.aborted, true);
    assert.equal(reads, 1);
  } finally {
    await server.close();
  }
});

test('closing the session aborts detached work and clears the handle registry', async () => {
  const entered = Promise.withResolvers();
  const server = sessionOf((_sql, _bindings, signal) => new Promise((_, reject) => {
    entered.resolve(signal);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }), sessionCoverage);
  const start = await payload(server, 'start_analysis', sessionStart);
  const signal = await entered.promise;
  await server.close();
  assert.equal(signal.aborted, true);
  assert.deepEqual(await payload(server, 'get_analysis_status', { session_id: start.session_id }),
    { error: 'UNKNOWN_SESSION' });
});

test('local session retention is bounded by entry count, elapsed time and serialized bytes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const scratch = createMcpAnalysisSessions(async ({ session_id, size = 0 }) => {
    const result = { session_id, status: 'completed', budget_usage: { queries: 0 }, result: { text: 'x'.repeat(size) } };
    return { id: session_id, result: Promise.resolve(result), getStatus: () => result, cancel() {} };
  }, 8 * 1024 * 1024);
  const retain = async (session_id, size) => {
    const { signal } = new AbortController();
    await scratch.start({ session_id, size }, signal);
    scratch.finishStart(signal, true);
  };
  try {
    for (let slot = 0; slot < 17; slot++) await retain(String(slot));
    assert.throws(() => scratch.result({ session_id: '0' }), { code: 'UNKNOWN_SESSION' });
    assert.equal(scratch.result({ session_id: '16' }).status, 'completed');
    await retain('large-1', 3 * 1024 * 1024);
    await retain('large-2', 3 * 1024 * 1024);
    assert.throws(() => scratch.result({ session_id: 'large-1' }), { code: 'UNKNOWN_SESSION' });
    assert.equal(scratch.result({ session_id: 'large-2' }).status, 'completed');
    t.mock.timers.tick(300_001);
    assert.throws(() => scratch.result({ session_id: 'large-2' }), { code: 'UNKNOWN_SESSION' });
  } finally {
    scratch.close();
  }
});

test('a hidden quality profile looks unknown under a policy without profiles', async () => {
  const server = sessionOf(() => assert.fail('a hidden profile must not read'), { profiles: [] });
  const args = { ...sessionStart, goal: 'profile_quality', metric: 'orders', time_dimension: 'day' };
  try {
    for (const dimension of ['account', 'time', 'does_not_exist']) {
      assert.deepEqual(await payload(server, 'start_analysis', { ...args, allowed_dimensions: [dimension] }),
        { error: 'UNKNOWN_DIMENSION' });
    }
  } finally {
    await server.close();
  }
});

test('terminal SDK status is visible before the promise settles and cannot be published twice', async () => {
  const gate = Promise.withResolvers();
  const id = { session_id: 'instant' };
  const done = { ...id, status: 'cancelled', budget_usage: { queries: 1 }, error: 'CANCELLED' };
  const registry = createMcpAnalysisSessions(async () => ({
    id: id.session_id, getStatus: () => done, result: gate.promise, cancel() {},
  }), 1024);
  const { signal } = new AbortController();
  try {
    assert.deepEqual(await registry.start({}, signal), done);
    registry.finishStart(signal, true);
    assert.deepEqual(registry.result(id), done);
    gate.reject(new Error('late transport failure'));
    await Promise.resolve();
    assert.deepEqual(registry.status(id), done);
    assert.throws(() => registry.evidence({ ...id, evidence_id: 'draft' }), { code: 'UNKNOWN_EVIDENCE' });
  } finally {
    registry.close();
  }
});

test('a malformed terminal value cannot strand an opening or occupy a retained session slot', async () => {
  let malformed = true;
  const registry = createMcpAnalysisSessions(async () => {
    const state = { session_id: 'ready', status: 'completed', budget_usage: { queries: 1 },
      result: { evidence: [], value: malformed ? 1n : '1' } };
    return { id: 'ready', getStatus: () => state, result: Promise.resolve(state), cancel() {} };
  }, 1024);
  try {
    await assert.rejects(registry.start({}, new AbortController().signal), { code: 'INVALID_RESULT' });
    malformed = false;
    const { signal } = new AbortController();
    await registry.start({}, signal);
    registry.finishStart(signal, true);
    assert.equal(registry.result({ session_id: 'ready' }).result.value, '1');
  } finally {
    registry.close();
  }
});
