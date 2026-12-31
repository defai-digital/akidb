// Licensed under the Apache License, Version 2.0.

import { check, fields, freeze, identifier, items, positive } from './contract.mjs';
import { catalogPlan, requireModel } from './catalog.mjs';
import { matchRollup } from './rollup.mjs';

const nonnegative = n => Number.isSafeInteger(n) && n >= 0;
const sum = (members, key) => members.reduce((total, member) => total + member[key], 0);

function validateCandidates(model, input) {
  const candidates = items(input, 8, 'LIMIT_EXCEEDED');
  const names = new Set();
  for (const candidate of candidates) {
    fields(candidate, ['rollup', 'storage_bytes', 'build_us', 'maintenance_us']);
    const { rollup, storage_bytes, build_us, maintenance_us } = candidate;
    check(identifier(rollup) && Object.hasOwn(model.rollups ?? {}, rollup) && !names.has(rollup));
    check(positive(storage_bytes) && nonnegative(build_us) && nonnegative(maintenance_us));
    names.add(rollup);
  }
  for (const key of ['storage_bytes', 'build_us', 'maintenance_us']) {
    check(Number.isSafeInteger(sum(candidates, key)), 'LIMIT_EXCEEDED');
  }
  return candidates.sort((a, b) => a.rollup < b.rollup ? -1 : 1);
}

function validateWorkload(model, input, names) {
  const workload = items(input, 256, 'LIMIT_EXCEEDED');
  check(workload.length > 0);
  const seen = new Set();
  let baseline = 0;
  return workload.map(entry => {
    fields(entry, ['id', 'request', 'executions', 'raw_us', 'rollup_us']);
    const { id, request, executions, raw_us, rollup_us } = entry;
    check(identifier(id) && !seen.has(id) && positive(executions) && nonnegative(raw_us));
    seen.add(id);
    baseline += executions * raw_us;
    check(Number.isSafeInteger(baseline), 'LIMIT_EXCEEDED');
    fields(rollup_us, [], names);
    const { plan, window } = catalogPlan(model, request, false);
    const costs = names.map(name => {
      if (!Object.hasOwn(rollup_us, name)) return raw_us;
      const cost = rollup_us[name];
      check(nonnegative(cost));
      return cost < raw_us && matchRollup(model, name, plan, window) ? cost : raw_us;
    });
    return { id, executions, raw_us, costs };
  });
}

// Extending every subset by one candidate takes one minimum per workload
// entry. All weighted costs are bounded by the checked raw baseline.
function scanCosts(workload, count) {
  const totals = new Float64Array(1 << count);
  const fastest = new Float64Array(totals.length);
  for (const { executions, raw_us, costs } of workload) {
    fastest[0] = raw_us;
    totals[0] += executions * raw_us;
    for (const [i, cost] of costs.entries()) {
      const bit = 1 << i;
      for (let subset = 0; subset < bit; subset++) {
        const read = Math.min(fastest[subset], cost);
        fastest[bit + subset] = read;
        totals[bit + subset] += executions * read;
      }
    }
  }
  return totals;
}

function prefer(left, right) {
  for (const key of ['total_us', 'storage_bytes', 'build_us']) {
    if (left[key] !== right[key]) return left[key] < right[key];
  }
  if (left.selected.length !== right.selected.length) return left.selected.length < right.selected.length;
  return left.selected.join('\0') < right.selected.join('\0');
}

/** Estimate one measured horizon. No queries, grants or materializations are opened. */
export function adviseRollups(model, input) {
  requireModel(model);
  fields(input, ['workload', 'candidates', 'budget']);
  const { budget } = input;
  fields(budget, ['max_bytes', 'max_build_us']);
  check(nonnegative(budget.max_bytes) && nonnegative(budget.max_build_us));
  const candidates = validateCandidates(model, input.candidates);
  const names = candidates.map(item => item.rollup);
  const workload = validateWorkload(model, input.workload, names);
  const scans = scanCosts(workload, names.length);
  const raw_us = scans[0];
  let best = { selected: [], storage_bytes: 0, build_us: 0, maintenance_us: 0, scan_us: raw_us, total_us: raw_us };
  for (let subset = 1; subset < scans.length; subset++) {
    const members = candidates.filter((_, i) => subset & (1 << i));
    const storage_bytes = sum(members, 'storage_bytes');
    const build_us = sum(members, 'build_us');
    if (storage_bytes > budget.max_bytes || build_us > budget.max_build_us) continue;
    const maintenance_us = sum(members, 'maintenance_us');
    const scan_us = scans[subset];
    // A sum above the safe integer range cannot beat the raw alternative.
    const total_us = scan_us + build_us + maintenance_us;
    if (total_us > best.total_us) continue;
    const option = { selected: members.map(item => item.rollup), storage_bytes, build_us,
      maintenance_us, scan_us, total_us };
    if (prefer(option, best)) best = option;
  }
  const selected = best.selected.map(name => names.indexOf(name));
  const routes = workload.map(({ id, raw_us, costs }) => {
    const route = { id, rollup: null, read_us: raw_us };
    for (const i of selected) {
      if (costs[i] < route.read_us) {
        route.read_us = costs[i];
        route.rollup = names[i];
      }
    }
    return route;
  });
  return freeze({ ...best, routes, raw_us, savings_us: raw_us - best.total_us });
}
