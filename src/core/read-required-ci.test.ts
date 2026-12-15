import assert from 'node:assert/strict';
import test from 'node:test';
import { readRequiredCi, type RequiredCiExecutor } from './read-required-ci.js';

const OWNER = 'acme';
const REPO = 'widget';
const BRANCH = 'release/2026.12';
const TRUNK = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const MAC = 'check (macos-latest)';
const LINUX = 'check (ubuntu-latest)';
const ROOT = '/repo';
const QUERY = `query($owner:String!, $repo:String!, $oid:GitObjectID!, $endCursor:String) {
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

const branch = (sha = TRUNK, name = BRANCH) => ({
  name,
  commit: { sha },
  protection: { required_status_checks: {
    contexts: [MAC, LINUX],
    checks: [{ context: MAC, app_id: 42 }, { context: LINUX, app_id: 43 }],
  } },
});
const rules = [[{ type: 'required_status_checks', parameters: { required_status_checks: [
  { context: MAC, integration_id: 42 }, { context: LINUX, integration_id: 43 },
] } }]];
const check = (name: string, conclusion: string, appId: number) => ({
  __typename: 'CheckRun', name, status: 'COMPLETED', conclusion,
  checkSuite: { app: { databaseId: appId } },
});
const page = (nodes: readonly unknown[], totalCount = nodes.length, more = false, oid = HEAD) => ({
  data: { repository: { object: { oid, statusCheckRollup: {
    contexts: { nodes, totalCount, pageInfo: more ? { hasNextPage: true, endCursor: 'next' } : { hasNextPage: false, endCursor: null } },
  } } } },
});
const checks = (linux = 'SUCCESS', mac = 'SUCCESS') => [page([
  check(LINUX, linux, 43), check(MAC, mac, 42),
])];

type Call = { readonly command: string; readonly args: readonly string[]; readonly options: { readonly cwd: string } };

function fakeExecutor(responses: readonly unknown[]): { readonly executor: RequiredCiExecutor; readonly calls: Call[] } {
  const calls: Call[] = [];
  let index = 0;
  const executor: RequiredCiExecutor = async (command, args, options) => {
    calls.push({ command, args, options });
    const response = responses[index++];
    if (response instanceof Error) throw response;
    if (typeof response === 'string') return { stdout: response };
    return { stdout: JSON.stringify(response) };
  };
  return { executor, calls };
}

function validResponses(rollup: unknown = checks()): readonly unknown[] {
  return [branch(), rules, rollup];
}

function assertPolicyCalls(calls: readonly Call[]): void {
  assert.deepEqual(calls.slice(0, 2), [
    { command: 'gh', args: ['api', 'repos/acme/widget/branches/release%2F2026.12'], options: { cwd: ROOT } },
    { command: 'gh', args: ['api', 'repos/acme/widget/rules/branches/release%2F2026.12?per_page=100', '--paginate', '--slurp'], options: { cwd: ROOT } },
  ]);
}

function assertGraphqlCall(call: Call | undefined): void {
  assert.ok(call);
  assert.deepEqual(call, {
    command: 'gh',
    options: { cwd: ROOT },
    args: ['api', 'graphql', '--paginate', '--slurp', '-f', `query=${QUERY}`,
      '-f', 'owner=acme', '-f', 'repo=widget', '-f', `oid=${HEAD}`],
  });
}

function input(executor: RequiredCiExecutor) {
  return { repoRoot: ROOT, nameWithOwner: `${OWNER}/${REPO}`, branch: BRANCH, trunkSha: TRUNK, headSha: HEAD, executor };
}

test('reads branch policy and required result pages through the injected executor', async () => {
  const { executor, calls } = fakeExecutor(validResponses());
  assert.deepEqual(await readRequiredCi(input(executor)), {
    status: 'passed', checks: [{ name: MAC, state: 'passed' }, { name: LINUX, state: 'passed' }],
  });
  assertPolicyCalls(calls);
  assert.equal(calls.length, 3);
  assertGraphqlCall(calls[2]);
});

test('keeps the existing classifier meaning for cancelled macOS and passed Ubuntu', async () => {
  const { executor } = fakeExecutor(validResponses(checks('SUCCESS', 'CANCELLED')));
  assert.deepEqual(await readRequiredCi(input(executor)), {
    status: 'unproven', checks: [{ name: MAC, state: 'unproven' }, { name: LINUX, state: 'passed' }],
  });
});

test('queued required checks stay pending', async () => {
  const queued = [page([
    { ...check(LINUX, 'SUCCESS', 43), status: 'QUEUED', conclusion: null }, check(MAC, 'SUCCESS', 42),
  ])];
  const { executor } = fakeExecutor(validResponses(queued));
  assert.deepEqual(await readRequiredCi(input(executor)), {
    status: 'pending', checks: [{ name: MAC, state: 'passed' }, { name: LINUX, state: 'pending' }],
  });
});

test('a changed branch SHA makes the policy unreadable and skips result reads', async () => {
  const { executor, calls } = fakeExecutor([branch('c'.repeat(40)), rules, checks()]);
  const result = await readRequiredCi(input(executor));
  assert.equal(result.status, 'list-unreadable');
  assert.equal(calls.length, 2);
  assertPolicyCalls(calls);
});

test('missing required rule metadata is unreadable and never succeeds', async () => {
  const { executor, calls } = fakeExecutor([branch(), [] , checks()]);
  const result = await readRequiredCi(input(executor));
  assert.equal(result.status, 'list-unreadable');
  assert.equal(calls.length, 2);
});

test('malformed rule pages cannot grant success', async () => {
  for (const malformed of [undefined, 'bad', [{}], [[{ type: 'workflows' }]]]) {
    const { executor, calls } = fakeExecutor([branch(), malformed, checks()]);
    assert.equal((await readRequiredCi(input(executor))).status, 'list-unreadable');
    assert.equal(calls.length, 2);
  }
});

test('archived repositories do not yield a passing required-check verdict', async () => {
  const archivedBranch = { ...branch(), archived: true };
  const { executor, calls } = fakeExecutor([archivedBranch, rules, checks()]);
  const result = await readRequiredCi(input(executor));
  assert.equal(result.status, 'list-unreadable');
  assert.equal(calls.length, 2);
});

test('a required check published by the wrong app is unreadable', async () => {
  const { executor } = fakeExecutor(validResponses([page([check(MAC, 'SUCCESS', 9), check(LINUX, 'SUCCESS', 43)])]));
  const result = await readRequiredCi(input(executor));
  assert.equal(result.status, 'runs-unreadable');
});

test('duplicate required result names are unreadable', async () => {
  const { executor } = fakeExecutor(validResponses([page([
    check(MAC, 'SUCCESS', 42), check(MAC, 'SUCCESS', 42), check(LINUX, 'SUCCESS', 43),
  ], 3)]));
  assert.equal((await readRequiredCi(input(executor))).status, 'runs-unreadable');
});

test('GraphQL errors and refusal do not leak provider payloads', async () => {
  const refusal = { errors: [{ message: 'PRIVATE_PROVIDER_DETAIL' }] };
  const { executor } = fakeExecutor([branch(), rules, refusal]);
  const result = await readRequiredCi(input(executor));
  assert.equal(result.status, 'runs-unreadable');
  assert.equal(JSON.stringify(result).includes('PRIVATE_PROVIDER_DETAIL'), false);
});

test('malformed GraphQL JSON is unreadable without exposing the input', async () => {
  const { executor } = fakeExecutor([branch(), rules, 'PRIVATE_MALFORMED_JSON']);
  const result = await readRequiredCi(input(executor));
  assert.equal(result.status, 'runs-unreadable');
  assert.equal(JSON.stringify(result).includes('PRIVATE_MALFORMED_JSON'), false);
});

test('a readable policy with no required checks skips GraphQL', async () => {
  const noChecksBranch = { ...branch(), protection: { required_status_checks: { contexts: [], checks: [] } } };
  const { executor, calls } = fakeExecutor([noChecksBranch, [[]]]);
  assert.deepEqual(await readRequiredCi(input(executor)), { status: 'none-required' });
  assert.equal(calls.length, 2);
});

test('pagination preserves all nodes for classification', async () => {
  const pages = [page([check(LINUX, 'SUCCESS', 43)], 2, true), page([check(MAC, 'SUCCESS', 42)], 2)];
  const { executor, calls } = fakeExecutor(validResponses(pages));
  assert.equal((await readRequiredCi(input(executor))).status, 'passed');
  assertGraphqlCall(calls[2]);
});

test('a later valid read succeeds after a malformed result and does not reuse old responses', async () => {
  const responses = [branch(), rules, 'bad', ...validResponses(checks())];
  const { executor, calls } = fakeExecutor(responses);
  assert.equal((await readRequiredCi(input(executor))).status, 'runs-unreadable');
  assert.equal((await readRequiredCi(input(executor))).status, 'passed');
  assert.equal(calls.length, 6);
});

test('a later failing read does not reuse an earlier success', async () => {
  const { executor } = fakeExecutor([...validResponses(checks()), ...validResponses(checks('FAILURE', 'SUCCESS'))]);
  assert.equal((await readRequiredCi(input(executor))).status, 'passed');
  assert.equal((await readRequiredCi(input(executor))).status, 'failed');
});

test('an invalid request identity performs zero IO', async () => {
  const invalidInputs = [
    { nameWithOwner: 'acme/widget/extra' }, { nameWithOwner: 'acme/..' }, { nameWithOwner: 'acme/.' },
    { nameWithOwner: '../repo' }, { nameWithOwner: 'bad/repo/name' },
    { nameWithOwner: 'bad owner/widget' }, { branch: '' }, { branch: '-main' }, { branch: '/main' },
    { branch: 'main/' }, { branch: 'main//canary' }, { branch: '@' }, { branch: 'main@{' },
    { branch: 'main/../canary' }, { branch: 'main/.hidden' }, { branch: 'main/segment.lock' },
    { branch: 'main.' }, { branch: 'main~bad' }, { branch: 'main[bad' }, { branch: 'main\\bad' },
    { branch: 'main\tbad' }, { trunkSha: 'A'.repeat(40) }, { headSha: 'short' },
  ];
  for (const change of invalidInputs) {
    const { executor, calls } = fakeExecutor([]);
    const result = await readRequiredCi({ ...input(executor), ...change });
    assert.equal(result.status, 'list-unreadable');
    assert.equal(calls.length, 0);
  }
});

test('literal HEAD and malformed Unicode branches are rejected before IO', async context => {
  for (const invalidBranch of ['HEAD', '\uD800', '\uDC00', 'feature/\uD800x', 'feature/x\uDC00']) {
    await context.test(JSON.stringify(invalidBranch), async () => {
      const { executor, calls } = fakeExecutor([]);
      const result = await readRequiredCi({ ...input(executor), branch: invalidBranch });
      assert.equal(result.status, 'list-unreadable');
      assert.equal(calls.length, 0);
    });
  }
});

test('case-sensitive and valid Unicode branch names are encoded as one route component', async () => {
  for (const [name, encodedName] of [
    ['head', 'head'], ['feature/HEAD', 'feature%2FHEAD'],
    ['feature/例/🚀', 'feature%2F%E4%BE%8B%2F%F0%9F%9A%80'],
  ] as const) {
    const { executor, calls } = fakeExecutor([branch(TRUNK, name), rules, checks()]);
    assert.equal((await readRequiredCi({ ...input(executor), branch: name })).status, 'passed');
    assert.deepEqual(calls.slice(0, 2), [
      { command: 'gh', args: ['api', `repos/${OWNER}/${REPO}/branches/${encodedName}`], options: { cwd: ROOT } },
      { command: 'gh', args: ['api', `repos/${OWNER}/${REPO}/rules/branches/${encodedName}?per_page=100`, '--paginate', '--slurp'], options: { cwd: ROOT } },
    ]);
    assert.equal(calls.length, 3);
  }
});

test('transport errors are bucketed without including executor messages', async () => {
  for (const responses of [[new Error('PRIVATE_BRANCH')], [branch(), rules, new Error('PRIVATE_GRAPHQL')]]) {
    const { executor } = fakeExecutor(responses);
    const result = await readRequiredCi(input(executor));
    assert.ok(result.status === 'list-unreadable' || result.status === 'runs-unreadable');
    assert.equal(JSON.stringify(result).includes('PRIVATE_'), false);
  }
});

test('the executor contract accepts only gh argument arrays and cwd options', async () => {
  const { executor, calls } = fakeExecutor(validResponses());
  await readRequiredCi(input(executor));
  assert.ok(calls.every(call => call.command === 'gh' && call.options.cwd === ROOT && Array.isArray(call.args)));
});
