import assert from 'node:assert/strict';
import test from 'node:test';
import { executeSafeLanding, type LandingExecutor } from './landing.js';
import { isLandingPrView, isLandingRepoView } from './landing-view.test.fixture.js';
import { repositoryQueueFixture, requiredCiFixture } from './required-ci.test.fixture.js';

const identity = { repo: 'acme/widget', branch: 'main', trunk: '1'.repeat(40) } as const;
const head = '2'.repeat(40);
const query = 'query($owner:String!,$name:String!,$branch:String!,$qualified:String!)'
  + '{repository(owner:$owner,name:$name){nameWithOwner ref(qualifiedName:$qualified){name target{oid}} mergeQueue(branch:$branch){id}}}';
const exact = [
  'api', 'graphql', '-f', `query=${query}`, '-f', 'owner=acme', '-f', 'name=widget',
  '-f', 'branch=main', '-f', 'qualified=refs/heads/main',
];
const answer = { data: { repository: {
  nameWithOwner: 'acme/widget', ref: { name: 'main', target: { oid: identity.trunk } }, mergeQueue: null,
} } };
const hosted = [...exact, '--hostname', 'github.example'];

test('answers the exact repository queue query with and without the supplied host', () => {
  assert.deepEqual(repositoryQueueFixture(exact, identity), answer);
  assert.deepEqual(repositoryQueueFixture(hosted, { ...identity, host: 'github.example' }), answer);
});

test('refuses any other repository queue arguments', () => {
  const replaced = (index: number, value: string) => exact.map((argument, at) => at === index ? value : argument);
  const rejected: readonly (readonly string[])[] = [
    replaced(3, `query=${query} `),
    replaced(3, `query=${query.replace('mergeQueue(branch:$branch){id}', 'mergeQueue{id}')}`),
    replaced(5, 'owner=other'),
    replaced(7, 'name=other'),
    replaced(9, 'branch=release'),
    replaced(11, 'qualified=refs/heads/release'),
    replaced(2, '-F'),
    exact.slice(0, -2),
    [...exact, '--paginate'],
    hosted,
    ['api', 'graphql', '--paginate', '--slurp', '-f', 'query=query { statusCheckRollup }', '-f', 'owner=acme', '-f', 'repo=widget', '-f', `oid=${head}`],
  ];
  for (const args of rejected) assert.equal(repositoryQueueFixture(args, identity), undefined, args.join(' '));
  for (const args of [exact, [...exact, '--hostname', 'other.example'], [...exact, '--host', 'github.example'], [...hosted, '--silent']]) {
    assert.equal(repositoryQueueFixture(args, { ...identity, host: 'github.example' }), undefined, args.join(' '));
  }
  for (const host of ['', ' github.example', 'bad\nhost', '-github.example']) {
    assert.equal(repositoryQueueFixture([...exact, '--hostname', host], { ...identity, host }), undefined);
  }
  assert.equal(repositoryQueueFixture(exact, { ...identity, repo: 'acme/widget/extra' }), undefined);
});

test('answers the query that a direct merge-commit landing sends after its CI read', async () => {
  let queueReads = 0;
  let merged = false;
  const executor: LandingExecutor = async (_command, args) => {
    const queue = repositoryQueueFixture(args, identity);
    if (queue !== undefined) queueReads += 1;
    const read = queue ?? requiredCiFixture(args, { ...identity, head });
    if (read !== undefined) return { stdout: JSON.stringify(read) };
    if (isLandingRepoView(args)) {
      return { stdout: JSON.stringify({ defaultBranchRef: { name: 'main', target: { oid: identity.trunk } }, nameWithOwner: identity.repo }) };
    }
    if (isLandingPrView(args, 42, ['before', 'after'])) {
      return { stdout: JSON.stringify({
        state: merged ? 'MERGED' : 'OPEN', mergedAt: merged ? '2026-01-01T00:00:00Z' : null,
        baseRefName: 'main', headRefOid: head, baseRefOid: identity.trunk, mergeCommit: merged ? { oid: '3'.repeat(40) } : null,
      }) };
    }
    assert.deepEqual(args, ['pr', 'merge', '42', '--merge', '--match-head-commit', head]);
    merged = true;
    return { stdout: '' };
  };
  const result = await executeSafeLanding({
    repoRoot: '/synthetic', prNumber: 42, mode: 'full', mergeCommit: true, executor,
    impact: {
      action: 'merge', reasons: [], overlappingFiles: [], lockfileChangedOnBoth: false, callerFilesChanged: [],
      carriedByPatchId: false, evaluatedRefs: { head, trunk: identity.trunk },
    },
  });
  assert.equal(result.status, 'merged', result.reason);
  assert.equal(queueReads, 1);
});
