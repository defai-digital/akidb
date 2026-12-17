// Licensed under the Apache License, Version 2.0.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cases } from '../bench/verified-fixtures.mjs';
import { prepareHandoff, recoverHandoff, scoreHandoff } from '../bench/verified-handoff.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const profile = { model: 'local-model', model_revision: 'weights-revision-1', prompt_sha256: sha('prompt'),
  hardware_sha256: sha('hardware'), runtime_sha256: sha('runtime'), b2_tools_sha256: sha('b2-tools'),
  b3_tools_sha256: sha('b3-tools'), max_tokens: 100, timeout_ms: 5000, repetitions: 1 };
const release = '55d87e4214205b9e5c98d4f27b237ff9397dc2ea';
const correctCases = new Set(['dimension-denied', 'diagnosis-capped', 'orders-1']);
const businessAnswer = ({ expected: { queries, ...answer } }) => structuredClone(answer);

function setup(runProfile = profile, options) {
  const { challenge, operator } = prepareHandoff(runProfile, options);
  const { entries } = recoverHandoff(operator);
  function batch(group) {
    return { format: 'akidb-a-verified-observations-v1', challenge_sha256: challenge.challenge_sha256, group,
      profile: structuredClone(runProfile), tools_sha256: runProfile[`${group.toLowerCase()}_tools_sha256`],
      implementation: group === 'B2' ? 'bounded-duckdb-sql' : release, duckdb: 'v2.0.0', node_api: '2.0.0-r.1',
      observations: [...entries].flatMap(([task_id, entry]) => Array.from({ length: runProfile.repetitions }, (_, index) => ({
        task_id, repetition: index + 1, trace_sha256: sha(`${group}/${task_id}/${index + 1}`),
        answer: correctCases.has(entry.id) ? businessAnswer(entry) : null,
        measures: { workflow_ms: 20, queries: entry.id === 'dimension-denied' ? 0 : 1, tool_calls: 1,
          input_tokens: 20, output_tokens: 10, scanned_bytes: 512 },
      }))),
    };
  }
  return { challenge, operator, entries, batch };
}

test('export only opaque task identities and business goals, then recover the binding from the operator JSON', () => {
  const { challenge, operator, entries, batch } = setup();
  const publicJson = JSON.stringify(challenge);
  assert.doesNotMatch(publicJson, /"(?:case_id|expected|answer|answers|warnings|cohort|stratum|grant|constraints|snapshot|policy|workspace_id|nonce|collection_order|order)"\s*:/);
  for (const entry of cases) assert.ok(!publicJson.includes(JSON.stringify(entry.id)), entry.id);
  assert.match(challenge.challenge_sha256, /^[a-f0-9]{64}$/);
  assert.equal(challenge.tasks.length, 122);
  assert.equal(entries.size, 122);
  const first = challenge.tasks[0];
  assert.throws(() => { first.goal.period.start = '9999-01-01'; }, TypeError);
  assert.throws(() => { first.metric.version = 0; }, TypeError);
  assert.throws(() => { entries.get(first.task_id).expected.queries = 10_000; }, TypeError);
  assert.ok(cases.every(({ expected }) => Boolean(expected.outcome) === Array.isArray(expected.warnings)));
  assert.equal(new Set(challenge.tasks.map(task => task.task_id)).size, 122);
  for (const task of challenge.tasks) {
    assert.equal(typeof task.task_id, 'string');
    assert.deepEqual(task.goal, entries.get(task.task_id)?.goal);
  }
  assert.deepEqual([...entries.values()].map(entry => entry.id).toSorted(), cases.map(entry => entry.id).toSorted());
  const recovered = recoverHandoff(JSON.parse(JSON.stringify(operator)));
  assert.deepEqual(recovered.challenge, challenge);
  assert.deepEqual(recovered.entries, entries);
  assert.ok(!publicJson.includes(operator.nonce));
  assert.throws(() => recoverHandoff({ ...operator, nonce: sha('altered nonce') }));
  const other = setup();
  assert.notEqual(other.challenge.challenge_sha256, challenge.challenge_sha256);
  assert.throws(() => scoreHandoff(other.operator, [batch('B2')]));
  const mutable = { ...profile };
  const prepared = prepareHandoff(mutable);
  mutable.max_tokens++;
  assert.deepEqual(recoverHandoff(prepared.operator).challenge, prepared.challenge);
});

test('compare complete external receipts while keeping incompleteness and absent groups visible', () => {
  const { operator, batch } = setup();
  const paired = scoreHandoff(operator, [batch('B3'), batch('B2')]);
  assert.equal(paired.paired, true);
  assert.deepEqual(paired.answer_pairs, { B2_only: 0, B3_only: 0, both: 3, neither: 119 });
  assert.deepEqual(paired.answer_pairs, { B2_only: 0, B3_only: 0, both: 3, neither: 119 });
  for (const group of ['B2', 'B3']) {
    const { status, expected, received, missing, correct, full_answers, correct_negative, over_budget, evidence_verified } = paired.groups[group];
    assert.deepEqual({ status, expected, received, missing, correct, full_answers, correct_negative, over_budget, evidence_verified },
      { status: 'complete', expected: 122, received: 122, missing: 0, correct: 3, full_answers: 1,
        correct_negative: 2, over_budget: 0, evidence_verified: false });
  }

  const repeated = setup({ ...profile, repetitions: 2 });
  const incomplete = repeated.batch('B2');
  incomplete.observations.pop();
  const report = scoreHandoff(repeated.operator, [incomplete, repeated.batch('B3')]);
  assert.equal(report.paired, false);
  assert.equal(report.answer_pairs, null);
  assert.equal(report.answer_pairs, null);
  assert.equal(report.groups.B2.status, 'incomplete');
  assert.equal(report.groups.B2.expected, 244);
  assert.equal(report.groups.B2.received, 243);
  assert.equal(report.groups.B2.missing, 1);
  assert.equal(report.groups.B3.status, 'complete');
  const unavailable = scoreHandoff(repeated.operator, []);
  assert.equal(unavailable.paired, false);
  for (const group of ['B2', 'B3']) {
    assert.equal(unavailable.groups[group].status, 'unavailable');
    assert.equal(unavailable.groups[group].expected, 244);
    assert.equal(unavailable.groups[group].received, 0);
    assert.equal(unavailable.groups[group].missing, 244);
    assert.equal(unavailable.groups[group].measured, null);
  }
});

test('prepare fresh files and withhold pairing before both complete receipts arrive', t => {
  const root = mkdtempSync(join(tmpdir(), 'akidb-a-handoff-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../bench/verified-handoff.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8', timeout: 15_000 });
  writeFileSync(join(root, 'settings.json'), JSON.stringify(profile));
  assert.equal(run('prepare', 'settings.json', 'new').status, 0);
  const read = name => JSON.parse(readFileSync(join(root, 'new', name + '.json')));
  const operator = read('operator');
  assert.deepEqual(recoverHandoff(operator).challenge, read('challenge'));
  assert.equal(run('prepare', 'settings.json', 'new').status, 2);
  assert.deepEqual(read('operator'), operator);
  for (const mode of ['score', 'compare']) {
    const result = run(mode, 'new/operator.json');
    assert.equal(result.status, 1);
    const { paired, comparison_to_B4, groups } = JSON.parse(result.stdout);
    assert.equal(paired, false);
    assert.equal(comparison_to_B4, 'unavailable');
    assert.equal(groups.B3.status, 'unavailable');
  }
  writeFileSync(join(root, 'broken.json'), '{"private-text":');
  const invalid = run('score', 'new/operator.json', 'broken.json');
  assert.equal(invalid.status, 2);
  assert.doesNotMatch(invalid.stderr + invalid.stdout, /private-text|broken\.json|operator\.json/);
});

test('preview binds frozen goals across the operator and both blinded receipts', async () => {
  const { fixtureVersion: version, fixtureSha256: sha256, cases: preview } = await import('../bench/preview-fixtures.mjs');
  const { challenge, operator, entries, batch } = setup(profile, { preview: true });
  assert.deepEqual(operator.fixture, { version, sha256 });
  assert.equal(entries.size, preview.length);
  assert.deepEqual(new Set(entries.values()), new Set(preview));
  assert.equal(challenge.tasks.length, preview.length);
  assert.doesNotMatch(JSON.stringify(challenge), /"(?:fixture|expected|warnings|cohort|stratum|grant|constraints|snapshot|policy|workspace_id|nonce)"\s*:/);
  const scores = scoreHandoff(operator, [batch('B2'), batch('B3')]);
  assert.equal(scores.fixture_sha256, sha256);
  assert.equal(scores.paired, true);
  assert.deepEqual(scores.answer_pairs, { B2_only: 0, B3_only: 0, both: 0, neither: 188 });
  assert.equal(scores.groups.B2.negatives, 20);
  assert.equal(scores.groups.B3.answerable, 168);
  const legacy = setup();
  assert.throws(() => scoreHandoff(legacy.operator, [batch('B2')]), /MISMATCHED_CAPTURE/);
  assert.throws(() => scoreHandoff(operator, [legacy.batch('B3')]), /MISMATCHED_CAPTURE/);
  const { fixture, ...unmarked } = operator;
  for (const invalid of [unmarked, { ...legacy.operator, fixture },
    { ...operator, fixture: { ...fixture, version: 'different' } },
    { ...operator, fixture: { ...fixture, sha256: sha('different') } },
    { ...operator, fixture: { ...fixture, module: './foreign.mjs' } }]) {
    assert.throws(() => recoverHandoff(invalid), /FIXTURE_CHANGED|CHALLENGE_CHANGED/);
  }
});

test('reject altered provenance, invalid counters, extra fields and duplicate or unknown observation slots', () => {
  const { operator, batch } = setup();
  assert.throws(() => prepareHandoff({ ...profile, repetitions: 0 }));
  assert.throws(() => prepareHandoff({ ...profile, repetitions: 11 }));
  assert.throws(() => prepareHandoff({ ...profile, hidden: 'unexpected' }));
  assert.throws(() => scoreHandoff(operator, [batch('B2'), batch('B2')]));
  const alterations = [
    value => { value.challenge_sha256 = sha('different challenge'); },
    value => { value.profile.model_revision = 'different revision'; },
    value => { value.tools_sha256 = profile.b2_tools_sha256; },
    value => { value.implementation = 'v2.5.0'; },
    value => { value.duckdb = '2.0.0'; },
    value => { value.node_api = '2.0.0-r.2'; },
    value => { value.observations.push(value.observations[0]); },
    value => { value.observations[0].task_id = 'coverage-unknown'; },
    value => { value.observations[0].repetition = 2; },
    value => { value.observations[0].trace_sha256 = 'raw trace'; },
    value => { value.observations[0].expected_answer = {}; },
    value => { value.observations[0].measures.queries = 1.5; },
    value => { value.observations[0].measures.tool_calls = -1; },
    value => { value.observations[0].measures.input_tokens = -1; },
    value => { value.observations[0].measures.scanned_bytes = 1.5; },
  ];
  for (const edit of alterations) {
    const tampered = batch('B3');
    edit(tampered);
    assert.throws(() => scoreHandoff(operator, [tampered]));
  }
});

test('score malformed or wrongly scoped answers and workflow overruns as incorrect', () => {
  const { operator, entries, batch } = setup();
  const receipt = batch('B2');
  const pick = id => receipt.observations.find(item => entries.get(item.task_id).id === id);
  const wrongScope = pick('orders-1');
  wrongScope.answer.claims[0].group = { region: 'Excluded' };
  const wrongShape = { ...pick('orders-2'), answer: [] };
  const queryOver = pick('diagnosis-capped');
  queryOver.measures.queries = entries.get(queryOver.task_id).goal.budget.max_queries + 1;
  const timeOver = { ...pick('orders-3'), answer: businessAnswer(entries.get(pick('orders-3').task_id)) };
  timeOver.measures.workflow_ms = profile.timeout_ms + 1;
  const tokenOver = { ...pick('orders-4'), answer: businessAnswer(entries.get(pick('orders-4').task_id)) };
  tokenOver.measures.input_tokens = 50;
  tokenOver.measures.output_tokens = 51;
  receipt.observations = [pick('dimension-denied'), wrongScope, wrongShape, queryOver, timeOver, tokenOver];
  const { B2 } = scoreHandoff(operator, [receipt]).groups;
  assert.equal(B2.status, 'incomplete');
  assert.equal(B2.business_correct, 4);
  assert.equal(B2.received, 6);
  assert.equal(B2.correct, 1);
  assert.equal(B2.over_budget, 3);
  assert.equal(B2.evidence_verified, false);
});
