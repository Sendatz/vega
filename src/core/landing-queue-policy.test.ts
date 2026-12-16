import assert from 'node:assert/strict';
import test from 'node:test';
import { readTargetLandingPolicy, readTargetRequiredCi } from './pr-required-ci.js';
import { readRequiredCi, type RequiredCiExecutor } from './read-required-ci.js';
import { requiredPolicy } from './required-policy.js';

const HEAD = 'b'.repeat(40);
const TRUNK = 'a'.repeat(40);
const QUEUE = { type: 'merge_queue', parameters: { merge_method: 'SQUASH' } };
const REQUIRED = { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'build', integration_id: 42 }] } };

function branch(names: readonly string[] = []) {
  return {
    name: 'main',
    commit: { sha: TRUNK },
    protection: { required_status_checks: { contexts: names, checks: names.map(context => ({ context, app_id: 42 })) } },
  };
}

function results(conclusion: string) {
  return [{ data: { repository: { object: { oid: HEAD, statusCheckRollup: { contexts: { totalCount: 1, nodes: [
    { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion, checkSuite: { app: { databaseId: 42 } } },
  ], pageInfo: { hasNextPage: false, endCursor: null } } } } } } }];
}

function fake(responses: readonly unknown[]) {
  const calls: (readonly string[])[] = [];
  const executor: RequiredCiExecutor = async (_command, args) => {
    const response = responses[calls.length];
    calls.push(args);
    if (response === undefined || response instanceof Error) throw new Error('unreadable');
    return { stdout: typeof response === 'string' ? response : JSON.stringify(response) };
  };
  return { executor, calls };
}

function target(executor: RequiredCiExecutor) {
  return {
    repoRoot: '/repo', headSha: HEAD, trunkSha: TRUNK, branch: 'main',
    nameWithOwner: 'acme/widget', url: 'https://github.com/acme/widget', executor,
  };
}

test('finds a queue rule on the second page when no checks are required', async () => {
  const { executor, calls } = fake([branch(), [[{ type: 'deletion' }], [QUEUE]]]);
  assert.deepEqual(await readTargetLandingPolicy(target(executor)), { ci: { status: 'none-required' }, queue: 'required' });
  assert.deepEqual(calls, [
    ['api', 'repos/acme/widget/branches/main', '--hostname', 'github.com'],
    ['api', 'repos/acme/widget/rules/branches/main?per_page=100', '--paginate', '--slurp', '--hostname', 'github.com'],
  ]);
});

test('keeps the queue required when checks pass or fail and reads rules once', async () => {
  for (const [conclusion, status] of [['SUCCESS', 'passed'], ['FAILURE', 'failed']] as const) {
    const { executor, calls } = fake([branch(['build']), [[REQUIRED], [QUEUE]], results(conclusion)]);
    assert.deepEqual(await readTargetLandingPolicy(target(executor)),
      { ci: { status, checks: [{ name: 'build', state: status }] }, queue: 'required' });
    assert.equal(calls.length, 3);
    assert.equal(calls.filter(args => args[1]?.includes('/rules/')).length, 1);
  }
});

test('keeps the queue required when only the check results are unreadable', async () => {
  const { executor } = fake([branch(['build']), [[QUEUE]], new Error('results')]);
  const read = await readTargetLandingPolicy(target(executor));
  assert.equal(read.ci.status, 'runs-unreadable');
  assert.equal(read.queue, 'required');
});

test('reports an absent queue for valid pages without one, including passed checks', async () => {
  for (const pages of [[[]], [[], []], [[{ type: 'deletion' }]]]) {
    const { executor } = fake([branch(), pages]);
    assert.equal((await readTargetLandingPolicy(target(executor))).queue, 'absent');
  }
  const passed = fake([branch(['build']), [[REQUIRED]], results('SUCCESS')]);
  assert.equal((await readTargetLandingPolicy(target(passed.executor))).queue, 'absent');
});

test('reports an unknown queue for malformed or unreadable policy', async () => {
  const cases: readonly (readonly [unknown, unknown])[] = [
    [branch(), []],
    [branch(), [[QUEUE], 'page']],
    [branch(), [[QUEUE, { type: '' }]]],
    [branch(), [[QUEUE, { type: 'workflows' }]]],
    [branch(), 'not json'],
    [branch(), new Error('rules')],
    [new Error('branch'), [[QUEUE]]],
    [{ ...branch(), commit: { sha: HEAD } }, [[QUEUE]]],
    [{ ...branch(), archived: true }, [[]]],
  ];
  for (const responses of cases) {
    const { executor } = fake(responses);
    const read = await readTargetLandingPolicy(target(executor));
    assert.equal(read.ci.status, 'list-unreadable');
    assert.equal(read.queue, 'unknown');
  }
});

test('reports an unknown queue for invalid identity without reading', async () => {
  for (const change of [{ nameWithOwner: null }, { url: null }, { headSha: 'bad' }, { branch: '-main' }]) {
    const { executor, calls } = fake([]);
    assert.equal((await readTargetLandingPolicy({ ...target(executor), ...change })).queue, 'unknown');
    assert.equal(calls.length, 0);
  }
});

test('leaves the required CI entrypoints and ordinary policy shape unchanged', async () => {
  const responses = [branch(['build']), [[REQUIRED, QUEUE]], results('SUCCESS')];
  const expected = { status: 'passed', checks: [{ name: 'build', state: 'passed' }] };
  assert.deepEqual(await readTargetRequiredCi(target(fake(responses).executor)), expected);
  assert.deepEqual(await readRequiredCi({ ...target(fake(responses).executor), nameWithOwner: 'acme/widget' }), expected);
  assert.deepEqual(requiredPolicy(branch(), [[{ type: 'deletion' }]], 'main', TRUNK),
    { requiredChecks: { kind: 'none' }, sources: [] });
  assert.deepEqual(requiredPolicy(branch(), [[QUEUE]], 'main', TRUNK),
    { requiredChecks: { kind: 'none' }, sources: [], mergeQueue: true });
});
