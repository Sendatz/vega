import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { requiredCiFixture } from './required-ci.test.fixture.js';

const repo = 'acme/widget';
const branch = 'feature/ci-fixture';
const trunk = '1'.repeat(40);
const head = '2'.repeat(40);
const identity = { repo, branch, trunk, head } as const;
const query = `query($owner:String!, $repo:String!, $oid:GitObjectID!, $endCursor:String) {
  repository(owner:$owner,name:$repo) {
    object(oid:$oid) {
      ... on Commit {
        oid
        statusCheckRollup {
          contexts(first:100,after:$endCursor) {
            totalCount
            nodes {
              __typename
              ... on CheckRun { name status conclusion checkSuite { app { databaseId } } }
              ... on StatusContext { context state }
            }
            pageInfo { hasNextPage endCursor }
          }
        }
      }
    }
  }
}`;

function run(args: readonly string[], input: Parameters<typeof requiredCiFixture>[1] = identity): unknown {
  return requiredCiFixture(args, input);
}

test('returns branch policy only for the exact branch read', () => {
  assert.deepEqual(run(['api', `repos/${repo}/branches/${encodeURIComponent(branch)}`]), {
    name: branch,
    commit: { sha: trunk },
    protection: { required_status_checks: { contexts: ['unit'], checks: [{ context: 'unit', app_id: 15368 }] } },
  });
  assert.deepEqual(run(['api', `repos/${repo}/branches/${encodeURIComponent(branch)}`, '--hostname', 'github.example']), {
    name: branch,
    commit: { sha: trunk },
    protection: { required_status_checks: { contexts: ['unit'], checks: [{ context: 'unit', app_id: 15368 }] } },
  });
});

test('returns rule pages and completed check rollup only for exact reads', () => {
  assert.deepEqual(run(['api', `repos/${repo}/rules/branches/${encodeURIComponent(branch)}?per_page=100`, '--paginate', '--slurp']), [[]]);
  const result = run(['api', 'graphql', '--paginate', '--slurp', '-f', `query=${query}`, '-f', 'owner=acme', '-f', 'repo=widget', `-f`, `oid=${head}`]);
  assert.deepEqual(result, [{ data: { repository: { object: { oid: head, statusCheckRollup: { contexts: {
    nodes: [{ __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { app: { databaseId: 15368 } } }],
    totalCount: 1,
    pageInfo: { hasNextPage: false },
  } } } } } }]);
  assert.deepEqual(run(['api', 'graphql', '--paginate', '--slurp', '-f', `query=${query}`, '-f', 'owner=acme', '-f', 'repo=widget', '-f', `oid=${head}`], { ...identity, conclusion: 'FAILURE', appId: 42 }), [{ data: { repository: { object: { oid: head, statusCheckRollup: { contexts: {
    nodes: [{ __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { app: { databaseId: 42 } } }],
    totalCount: 1,
    pageInfo: { hasNextPage: false },
  } } } } } }]);
  assert.deepEqual(run(['api', 'graphql', '--paginate', '--slurp', '-f', `query=${query.replace(/\s+/g, ' ')}`, '-f', 'owner=acme', '-f', 'repo=widget', '-f', `oid=${head}`]), run(['api', 'graphql', '--paginate', '--slurp', '-f', `query=${query}`, '-f', 'owner=acme', '-f', 'repo=widget', '-f', `oid=${head}`]));
});

test('refuses other commands, identities, flags, and merge queue reads', () => {
  const branchArgs = ['api', `repos/${repo}/branches/${encodeURIComponent(branch)}`];
  assert.equal(run(['api', 'graphql', '-f', 'query=mutation { mergeQueueEntry }']), undefined);
  assert.equal(run(['api', `repos/${repo}/merge-queue`]), undefined);
  assert.equal(run(['api', `repos/${repo}/branches/${encodeURIComponent(branch)}`, '--silent']), undefined);
  assert.equal(run([...branchArgs, '--hostname']), undefined);
  assert.equal(run([...branchArgs, '--hostname', '   ']), undefined);
  assert.equal(run([...branchArgs, '--hostname', 'bad\nhost']), undefined);
  assert.equal(run([...branchArgs, '--hostname', '--silent']), undefined);
  assert.equal(run([...branchArgs, '--hostname', '-github.example']), undefined);
  assert.equal(run(['api', `repos/acme/other/branches/${encodeURIComponent(branch)}`]), undefined);
  assert.equal(run(branchArgs, { ...identity, repo: 'acme/other' }), undefined);
  assert.equal(run(branchArgs, { ...identity, branch: 'other' }), undefined);
  assert.equal(run(['api', 'graphql', '--paginate', '--slurp', '-f', 'query=query { repository(owner:$owner,name:$repo) { object(oid:$oid) { statusCheckRollup { contexts { checkSuite } } } } }', '-f', 'owner=acme', '-f', 'repo=widget', '-f', `oid=${'3'.repeat(40)}`]), undefined);
  const exactQueryArgs = ['api', 'graphql', '--paginate', '--slurp', '-f', `query=${query}`, '-f', 'owner=acme', '-f', 'repo=widget', '-f', `oid=${head}`];
  assert.equal(run(exactQueryArgs.map((argument, index) => index === 5 ? `${argument} # statusCheckRollup contexts checkSuite` : argument)), undefined);
  assert.equal(run(exactQueryArgs.map((argument, index) => index === 5 ? argument.replace('totalCount', 'repositoryOwner') : argument)), undefined);
  assert.equal(run(['api', `repos/${repo}/branches/${encodeURIComponent('feature/ci-fixture?')}`]), undefined);
  assert.equal(run(['git', 'rev-parse', 'HEAD']), undefined);
});

test('serialized function runs as a standalone Node expression without evaluation', () => {
  const serialized = `(${requiredCiFixture.toString()})(['api', 'repos/acme/widget/branches/feature%2Fci-fixture'], {repo:'acme/widget',branch:'feature/ci-fixture',trunk:'${trunk}',head:'${head}'})`;
  const output = execFileSync(process.execPath, ['-e', `process.stdout.write(JSON.stringify(${serialized}))`], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(output), {
    name: branch,
    commit: { sha: trunk },
    protection: { required_status_checks: { contexts: ['unit'], checks: [{ context: 'unit', app_id: 15368 }] } },
  });
});
