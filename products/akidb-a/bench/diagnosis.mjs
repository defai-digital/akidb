// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { cpus, release } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values: { baseline, full, help } } = parseArgs({ options: {
  baseline: { type: 'string' }, full: { type: 'boolean' }, help: { type: 'boolean' },
} });
const usage = 'Usage: node bench/diagnosis.mjs --baseline <old/products/akidb-a> [--full]';
if (help) {
  console.log(usage);
  process.exit(0);
}
assert.ok(baseline, usage);

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const candidateSource = realpathSync(fileURLToPath(new URL('../src/', import.meta.url)));
const baselineSource = realpathSync(resolve(baseline, 'src'));
assert.notEqual(baselineSource, candidateSource, 'Provide a separate baseline source tree');

async function load(source, bounded) {
  const names = ['diagnosis', 'statistics', 'ratio-change', 'series', 'contract'];
  if (bounded) names.push('contribution-ranking', 'student');
  const source_sha256 = Object.fromEntries(names.map(name => {
    const file = `${name}.mjs`;
    return [file, digest(readFileSync(join(source, file)))];
  }));
  const { runDiagnosis } = await import(pathToFileURL(join(source, 'diagnosis.mjs')).href);
  return { runDiagnosis, source_sha256 };
}
const planners = {
  baseline: await load(baselineSource, false), candidate: await load(candidateSource, true),
};
const topK = 10;
const totalIds = ['total-before', 'total-after'];
const groupIds = ['group-before', 'group-after'];
const evidenceIds = [...totalIds, ...groupIds];
const magnitude = value => value < 0n ? -value : value;
const sum = values => values.reduce((a, b) => a + b, 0n);

function fixed(value, places) {
  if (places === 0) return String(value);
  const digits = String(magnitude(value)).padStart(places + 1, '0');
  return `${value < 0n ? '-' : ''}${digits.slice(0, -places)}.${digits.slice(-places)}`;
}

function ratioMeasure(numerator, denominator) {
  const scaled = magnitude(numerator) * 100_000_000n;
  let rounded = scaled / denominator;
  const twice = 2n * (scaled % denominator);
  if (twice > denominator || (twice === denominator && rounded % 2n)) rounded++;
  return fixed(numerator < 0n ? -rounded : rounded, 8);
}

function fixture(aggregation, groups) {
  const ratio = aggregation === 'ratio_of_sums';
  const scale = aggregation === 'sum' ? 2 : 0;
  const unit = ratio ? 'USD/unit' : scale ? 'USD' : 'events';
  const model = { metrics: { metric: { aggregation, column: 'amount' } },
    columns: { amount: { type: 'DECIMAL(24,2)' } } };
  const request = {
    metric: 'metric', allowed_dimensions: ['region'], unit, allow_ratio_contributions: ratio,
    baseline_period: { start: '2026-09-01', end_exclusive: '2026-10-01' },
    period: { start: '2026-10-01', end_exclusive: '2026-11-01' },
    budget: { max_queries: 4, top_k: topK },
  };
  const count = BigInt(groups);
  const beforeBase = scale ? -9700n : 1500n;
  function result(id, rows, components) {
    return Object.freeze({
      result: Object.freeze({ exact: true, rows: Object.freeze(rows.map(Object.freeze)),
        groups_evaluated: rows.length, warnings: Object.freeze([]),
        ...(components && { ratio_components: Object.freeze(components.map(Object.freeze)) }) }),
      evidence: Object.freeze({ evidence_id: id }),
    });
  }

  // Each two adjacent groups balance variation of both measures. Closed-form
  // period totals are independent of the grouped reads. Spread the largest
  // signed pairs across the input so later groups can enter the top ten.
  const leaderStride = groups / topK;
  const cells = Array.from({ length: groups }, (_, index) => {
    const pair = Math.floor(index / 2);
    const sign = index % 2 ? -1n : 1n;
    const motion = sign * BigInt(pair % leaderStride === 0 ? 640 + 10 * (pair / leaderStride) : (pair * 7907 + 271) % 997 - 498);
    const denominatorMotion = 4n * sign * BigInt((pair * 211 + 17) % 47 - 23);
    return { key: index === groups - 1 ? null : `g${String(index).padStart(5, '0')}`,
      before: ratio ? 50n : beforeBase,
      after: ratio ? 104n + motion : beforeBase + 1n + motion,
      beforeDenominator: 100n, afterDenominator: 200n + denominatorMotion };
  });
  function reply(id, rows, value, denominator) {
    return result(id, rows.map(cell => ({
      ...(Object.hasOwn(cell, 'key') && { region: cell.key }),
      metric: ratio ? ratioMeasure(value(cell), denominator(cell)) : fixed(value(cell), scale),
    })), ratio && rows.map(cell => ({ numerator: String(value(cell)), denominator: String(denominator(cell)) })));
  }
  const totals = [{ before: count * (ratio ? 50n : beforeBase), after: count * (ratio ? 104n : beforeBase + 1n),
    beforeDenominator: count * 100n, afterDenominator: count * 200n }];
  const reads = [
    reply(totalIds[0], totals, cell => cell.before, cell => cell.beforeDenominator),
    reply(totalIds[1], totals, cell => cell.after, cell => cell.afterDenominator),
    reply(groupIds[0], cells, cell => cell.before, cell => cell.beforeDenominator),
    reply(groupIds[1], cells.toReversed(), cell => cell.after, cell => cell.afterDenominator),
  ];

  async function execute(period, groupBy) {
    return reads[2 * groupBy.length + Number(period === request.period)];
  }
  const total = ratio ? 2_000_000n : count;
  const outputScale = ratio ? 8 : scale;
  const ranked = cells.map(cell => {
    const numeratorChange = cell.after - cell.before;
    if (!ratio) return { key: cell.key, value: numeratorChange };
    const denominatorChange = cell.afterDenominator - cell.beforeDenominator;
    // Independent oracle from the two update paths. The fixture has aggregate
    // rates 0.50 and 0.52 and denominators 100*groups and 200*groups.
    const beforeDenominatorPath = 100n * numeratorChange - 52n * denominatorChange;
    const afterDenominatorPath = 100n * numeratorChange - 50n * denominatorChange;
    const scaled = (2n * beforeDenominatorPath + afterDenominatorPath) * 100_000_000n;
    const divisor = 40_000n * count;
    assert.equal(scaled % divisor, 0n, 'fixture must terminate at eight ratio digits');
    return { key: cell.key, value: scaled / divisor };
  }).sort((a, b) => {
    if (magnitude(a.value) !== magnitude(b.value)) return magnitude(a.value) > magnitude(b.value) ? -1 : 1;
    if (a.key === null || b.key === null) return a.key === null ? 1 : -1;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  assert.equal(sum(ranked.map(cell => cell.value)), total);
  assert.ok(ranked.slice(0, topK).some(cell => cell.value > 0n) && ranked.slice(0, topK).some(cell => cell.value < 0n));
  const expectedClaim = (index, scope, value, ids) => ({
    claim_id: `c${index}`, type: ratio ? 'ratio_contribution' : 'additive_contribution', ...scope,
    delta: fixed(value, outputScale), total_delta: fixed(total, outputScale),
    contribution_share: Number(value) / Number(total), unit, evidence_ids: ids,
    verification: 'reconciled', causal_claim: false,
  });
  const omitted = ranked.slice(topK);
  const expected = {
    outcome: 'verified', claims: [expectedClaim(1, { group: {} }, total, totalIds),
      ...ranked.slice(0, topK).map(({ key, value }, i) => expectedClaim(i + 2, { group: { region: key } }, value, evidenceIds))],
    evidence: reads.map(read => read.evidence), warnings: omitted.length ? ['TOP_K_TRUNCATED'] : [],
  };
  const remainder = omitted.length ? [expectedClaim(topK + 2, { dimension: 'region', omitted_groups: omitted.length },
    sum(omitted.map(cell => cell.value)), evidenceIds)] : undefined;
  return { model, request, execute, expected, remainder, sha256: digest(JSON.stringify({ model, request, reads })) };
}

function summarize(samples_ms) {
  const sorted = samples_ms.toSorted((a, b) => a - b);
  const rank = fraction => sorted[Math.ceil(fraction * sorted.length) - 1];
  return { p50: rank(0.50), p95: rank(0.95), samples_ms };
}

const samplesPerVariant = full ? 80 : 4;
const warmupPerVariant = full ? 24 : 2;
const report = {
  workload: 'matched-diagnosis-planner-v1', mode: full ? 'full' : 'smoke',
  boundary: { included: 'runDiagnosis including four in-memory exact replies and claim construction',
    excluded: 'fixture construction, oracle verification, SDK, SQL, I/O and result serialization', concurrency: 1 },
  method: { warmup_per_variant: warmupPerVariant, samples_per_variant: samplesPerVariant,
    order: 'baseline/candidate then candidate/baseline, alternating per pair', percentile: 'nearest-rank, milliseconds' },
  environment: { node: process.version, platform: process.platform, arch: process.arch, kernel: release(), cpu: cpus()[0].model },
  harness_sha256: digest(readFileSync(new URL(import.meta.url))),
  sources: Object.fromEntries(Object.entries(planners).map(([name, planner]) => [name, planner.source_sha256])),
  results: [],
};

for (const groups of [10, 10_000]) {
  for (const aggregation of ['count', 'sum', 'ratio_of_sums']) {
    const { model, request, execute, expected, remainder, sha256 } = fixture(aggregation, groups);
    const samples = { baseline: [], candidate: [] };
    for (let pair = 0; pair < warmupPerVariant + samplesPerVariant; pair++) {
      const order = pair % 2 ? ['candidate', 'baseline'] : ['baseline', 'candidate'];
      for (const name of order) {
        const start = performance.now();
        const actual = await planners[name].runDiagnosis(model, request, execute);
        const elapsed = performance.now() - start;
        const want = name === 'candidate' && remainder ? { ...expected, remainders: remainder } : expected;
        assert.deepEqual(actual, want, `${name} ${aggregation} ${groups} groups`);
        if (pair >= warmupPerVariant) samples[name].push(elapsed);
      }
    }
    report.results.push({ aggregation, groups, top_k: topK, fixture_sha256: sha256,
      ...(aggregation === 'ratio_of_sums' && { ratio_fixture: 'Exact eight-place contributions with no balancing residual' }),
      prior_claims_equal: true, omitted_groups: remainder?.[0].omitted_groups ?? 0,
      milliseconds: { baseline: summarize(samples.baseline), candidate: summarize(samples.candidate) } });
  }
}
console.log(JSON.stringify(report, null, 2));
