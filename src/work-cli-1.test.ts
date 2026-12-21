import assert from 'node:assert/strict';

import test from 'node:test';

import { evalSimpleGhShimInProcess } from './cli-test-runner.test.fixture.js';

import { makeFixture } from './work-cli.test.fixture.js';

import { makeFakeGhDir } from './work-cli-ext.test.fixture.js';

test('fake gh returns required CI reads only for matching fixture arguments', (t) => {
  const fx = makeFixture(t);
  const branch = 'topic/fixture';
  const head = 'a'.repeat(40);
  const trunk = 'b'.repeat(40);
  const binDir = makeFakeGhDir(fx.root, 'merged', branch, head, trunk);
  const runGh = (...args: string[]) => evalSimpleGhShimInProcess(binDir, args, fx.repo, fx.env);

  const repoRead = runGh('repo', 'view');
  assert.equal(repoRead.status, 0, repoRead.stderr);
  assert.equal(JSON.parse(repoRead.stdout).nameWithOwner, 'org/repo');
  assert.equal(JSON.parse(repoRead.stdout).defaultBranchRef.target.oid, trunk);

  const branchRead = runGh('api', 'repos/org/repo/branches/main');
  assert.equal(branchRead.status, 0, branchRead.stderr);
  assert.equal(JSON.parse(branchRead.stdout).name, 'main');
  assert.equal(JSON.parse(branchRead.stdout).commit.sha, trunk);
  assert.deepEqual(JSON.parse(branchRead.stdout).protection.required_status_checks.contexts, ['unit']);

  const rulesRead = runGh('api', 'repos/org/repo/rules/branches/main?per_page=100', '--paginate', '--slurp');
  assert.equal(rulesRead.status, 0, rulesRead.stderr);
  assert.deepEqual(JSON.parse(rulesRead.stdout), [[]]);

  const query = 'query($owner:String!, $repo:String!, $oid:GitObjectID!, $endCursor:String) { repository(owner:$owner,name:$repo) { object(oid:$oid) { ... on Commit { oid statusCheckRollup { contexts(first:100,after:$endCursor) { totalCount nodes { __typename ... on CheckRun { name status conclusion checkSuite { app { databaseId } } } ... on StatusContext { context state } } pageInfo { hasNextPage endCursor } } } } } } }';
  const graphRead = runGh('api', 'graphql', '--paginate', '--slurp', '-f', `query=${query}`, '-f', 'owner=org', '-f', 'repo=repo', '-f', `oid=${head}`);
  assert.equal(graphRead.status, 0, graphRead.stderr);
  const graphFixture = JSON.parse(graphRead.stdout)[0].data.repository.object;
  assert.equal(graphFixture.oid, head);
  assert.deepEqual(graphFixture.statusCheckRollup.contexts.nodes[0], {
    __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { app: { databaseId: 15368 } },
  });

  const sourceBranchRead = runGh('api', 'repos/org/repo/branches/topic%2Ffixture');
  assert.notEqual(sourceBranchRead.status, 0);

  const unrelatedQuery = runGh('api', 'graphql', '--paginate', '--slurp', '-f', 'query=query { viewer { login } }', '-f', 'owner=org', '-f', 'repo=repo', '-f', `oid=${head}`);
  assert.notEqual(unrelatedQuery.status, 0);

  const prRead = runGh('pr', 'view', branch);
  assert.equal(prRead.status, 0, prRead.stderr);
  assert.deepEqual(JSON.parse(prRead.stdout).statusCheckRollup[0], {
    __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS',
  });

  const unrelated = runGh('api', 'repos/org/repo/commits/main/status');
  assert.notEqual(unrelated.status, 0);
});

test('checks 1 & 25: task has no --stage option, primary help lists canonical 7 commands, help --all lists Advanced', async (t) => {
  const fx = makeFixture(t);

  const taskHelp = await fx.run(['task', '--help']);
  assert.equal(taskHelp.code, 0, taskHelp.stderr);
  assert.equal(taskHelp.stdout.includes('--stage'), false);

  for (const sub of ['add', 'reproduce', 'run-checks', 'record-review', 'check-merge', 'merge', 'stop', 'status', 'next']) {
    const subHelp = await fx.run(['task', sub, '--help']);
    assert.equal(subHelp.code, 0, subHelp.stderr);
    assert.equal(subHelp.stdout.includes('--stage'), false, `task ${sub} --help must not contain --stage`);
  }

  const primaryHelp = await fx.run(['--help']);
  assert.equal(primaryHelp.code, 0);
  assert.match(primaryHelp.stdout, /^Vega checks code changes and tracks tasks through review and merge\./);
  for (const primary of ['init', 'doctor', 'status', 'check', 'pack', 'trust', 'task']) {
    assert.match(primaryHelp.stdout, new RegExp(`\\n  ${primary}\\s+`), `primary help missing ${primary}`);
  }
  for (const hidden of ['pr', 'job-run', 'parallel-tasks', 'hook', 'fleet', 'mission', 'verdict', 'land', 'work', 'rules']) {
    assert.equal(new RegExp(`\\n  ${hidden}\\s+`).test(primaryHelp.stdout), false, `primary help must omit ${hidden}`);
  }

  const allHelp = await fx.run(['help', '--all']);
  assert.equal(allHelp.code, 0);
  assert.equal(allHelp.stdout.includes('\nPlumbing\n'), false);
  assert.equal(allHelp.stdout.toLowerCase().includes('ketchup'), false);
  const advancedSection = allHelp.stdout.slice(allHelp.stdout.indexOf('\nAdvanced\n'));
  for (const advanced of ['pr', 'job-run', 'parallel-tasks', 'hook']) {
    assert.match(advancedSection, new RegExp(`\\n  ${advanced}\\s+`), `Advanced section missing ${advanced}`);
  }

  for (const [alias, canonical] of [
    ['work', 'task'],
    ['rules', 'pack'],
    ['evolve', 'pack'],
    ['fleet', 'parallel-tasks'],
    ['mission', 'job-run'],
    ['verdict', 'pr'],
    ['land', 'pr'],
  ] as const) {
    const helpRes = await fx.run([alias, '--help']);
    assert.equal(helpRes.code, 0, `${alias} --help failed: ${helpRes.stderr}`);
    assert.match(helpRes.stdout, new RegExp(`^Usage: svega ${canonical} `));
    const helpCmdRes = await fx.run(['help', alias]);
    assert.equal(helpCmdRes.code, 0, `help ${alias} failed: ${helpCmdRes.stderr}`);
    assert.equal(helpCmdRes.stdout, helpRes.stdout);
  }
});
