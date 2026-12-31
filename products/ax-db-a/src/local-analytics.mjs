// Licensed under the Apache License, Version 2.0.

import { analyze, profileDataset } from './analysis.mjs';
import { fields, items, names } from './contract.mjs';

const pick = (source, keys) => Object.fromEntries(
  keys.filter(key => Object.hasOwn(source, key)).map(key => [key, source[key]]));

// One locally authorized snapshot shared by the service adapters.
export function createLocalAnalytics({ policy, read }, runtime) {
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
  const tools = {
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
  };
  return { model, allowed, plan, owner, run, tools };
}
