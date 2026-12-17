// Licensed under the Apache License, Version 2.0.

import { createHash, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AnalysisError, check } from './contract.mjs';
import { createLocalAnalytics } from './local-analytics.mjs';
import { createAnalyticsRuntime } from './runtime.mjs';

const hash = value => createHash('sha256').update(value).digest();
const validToken = token => typeof token === 'string' && /^[\x21-\x7e]{32,256}$/.test(token);
const proto = fileURLToPath(new URL('./proto/analytics.proto', import.meta.url));

export function grpcConfiguration(listen, token) {
  const port = /^(127\.0\.0\.1|\[::1\]):(\d{1,5})$/.exec(listen ?? '');
  check(port && Number(port[2]) <= 65535, 'INVALID_LISTEN_ADDRESS');
  check(validToken(token), 'INVALID_GRPC_TOKEN');
  return { listen, credential: hash('Bearer ' + token) };
}

function struct(value) {
  return { fields: Object.fromEntries(Object.entries(value)
    .filter(([, child]) => child !== undefined).map(([key, child]) => [key, protoValue(child)])) };
}

function protoValue(value) {
  if (value === null) return { nullValue: 0 };
  if (Array.isArray(value)) return { listValue: { values: value.map(protoValue) } };
  if (typeof value === 'object') return { structValue: struct(value) };
  if (typeof value === 'boolean') return { boolValue: value };
  if (typeof value === 'number') return { numberValue: value };
  check(typeof value === 'string', 'EXECUTION_FAILED');
  return { stringValue: value };
}

function argument(request) {
  const { filters, grouping, ...rest } = request;
  if (filters) rest.filters = filters.map(({ operator, ...filter }) => ({
    ...filter, op: String(operator ?? '').replace(/^FILTER_OPERATOR_/, '').toLowerCase(),
  }));
  if (grouping && grouping !== 'GROUPING_UNSPECIFIED') {
    rest.grouping = String(grouping).replace(/^GROUPING_/, '').toLowerCase();
  }
  return rest;
}

const statusByError = {
  UNKNOWN_METRIC: 'NOT_FOUND',
  UNKNOWN_DIMENSION: 'NOT_FOUND',
  INVALID_REQUEST: 'INVALID_ARGUMENT',
  INVALID_PLAN: 'INVALID_ARGUMENT',
  INVALID_FILTER: 'INVALID_ARGUMENT',
  ACCESS_DENIED: 'PERMISSION_DENIED',
  LIMIT_EXCEEDED: 'RESOURCE_EXHAUSTED',
  OWNER_BUSY: 'RESOURCE_EXHAUSTED',
  OVERLOADED: 'RESOURCE_EXHAUSTED',
  TIMEOUT: 'DEADLINE_EXCEEDED',
  CANCELLED: 'CANCELLED',
  INCOMPLETE_SOURCE: 'FAILED_PRECONDITION',
};

export async function serveGrpc({ policy, read, listen, credential }, signal, onListening) {
  let grpc, loader;
  try {
    grpc = await import('@grpc/grpc-js');
    loader = await import('@grpc/proto-loader');
  } catch {
    throw new AnalysisError('GRPC_UNAVAILABLE');
  }
  const definition = grpc.loadPackageDefinition(loader.loadSync(proto, { keepCase: true, enums: String }));
  const analytics = definition.akidb.analytics.v1.AnalyticsService;
  const runtime = createAnalyticsRuntime({ max_concurrent: 1, max_queued: 16 });
  const { tools } = createLocalAnalytics({ policy, read }, runtime);
  const server = new grpc.Server({
    'grpc.max_receive_message_length': 64 * 1024,
    'grpc.max_send_message_length': 40 * 1024 * 1024,
  });
  const handler = operation => async (call, respond) => {
    const supplied = call.metadata.get('authorization');
    if (supplied.length !== 1 || typeof supplied[0] !== 'string' ||
        !timingSafeEqual(credential, hash(supplied[0]))) {
      respond({ code: grpc.status.UNAUTHENTICATED, details: 'UNAUTHENTICATED' });
      return;
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    call.on('cancelled', cancel);
    const requestSignal = AbortSignal.any([controller.signal, signal]);
    try {
      if (call.cancelled || signal.aborted) return;
      const value = await operation(argument(call.request), requestSignal);
      if (requestSignal.aborted) return;
      check(Buffer.byteLength(JSON.stringify(value)) <= policy.budget.max_bytes, 'LIMIT_EXCEEDED');
      respond(null, { result: struct(value) });
    } catch (error) {
      if (requestSignal.aborted) return;
      const code = error instanceof AnalysisError ? error.code : 'EXECUTION_FAILED';
      const status = Object.hasOwn(statusByError, code) ? statusByError[code] : 'INTERNAL';
      respond({ code: grpc.status[status], details: code });
    } finally {
      call.off('cancelled', cancel);
    }
  };
  server.addService(analytics.service, {
    listMetrics: handler(tools.list_metrics),
    queryMetrics: handler(tools.query_metrics),
    profileDimension: handler(tools.profile_dimension),
  });
  const shutdown = () => server.forceShutdown();
  signal.addEventListener('abort', shutdown, { once: true });
  try {
    if (signal.aborted) return;
    const port = await new Promise((resolve, reject) =>
      server.bindAsync(listen, grpc.ServerCredentials.createInsecure(),
        (error, boundPort) => error ? reject(error) : resolve(boundPort)));
    if (signal.aborted) return;
    onListening(port);
    await new Promise(resolve => {
      signal.addEventListener('abort', resolve, { once: true });
    });
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    signal.removeEventListener('abort', shutdown);
    shutdown();
  }
}
