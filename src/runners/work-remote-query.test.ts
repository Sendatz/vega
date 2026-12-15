import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRepository } from '../core/pr-required-ci.js';
import { readObservationGroup, readObservationRepo, type ObservationQueryOptions } from './work-remote-query.js';
import type { WorkExecResult, WorkExecutor } from './work.js';

const ROOT = '/repo';
const ENV = { PATH: '/bin' };
const REPO = { nameWithOwner: 'owner/repo', host: 'git.example.test:8443' };
const REMOTE_JSON = { data: { repository: { nameWithOwner: 'owner/repo', q0: { nodes: [] } } } };
const PR_FRAGMENT = 'fragment Pr on PullRequest {number state headRefOid headRefName mergedAt mergeCommit{oid} isCrossRepository baseRepository{nameWithOwner} commits(last:1){nodes{commit{oid statusCheckRollup{state contexts(first:32){nodes{__typename ... on CheckRun{status conclusion}... on StatusContext{state}} pageInfo{hasNextPage}}}}}}}';

type Call = {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number };
};

function result(stdout: string, overrides: Partial<WorkExecResult> = {}): WorkExecResult {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: Buffer.from(stdout),
    stderr: Buffer.alloc(0),
    durationMs: 1,
    ...overrides,
  };
}

function setup(responses: readonly (WorkExecResult | Error)[], overrides: Partial<ObservationQueryOptions> = {}) {
  const calls: Call[] = [];
  let index = 0;
  const executor: WorkExecutor = async (command, args, options) => {
    calls.push({ command, args, options });
    const response = responses[index++];
    if (response instanceof Error) throw response;
    if (response === undefined) throw new Error('missing response');
    return response;
  };
  const options: ObservationQueryOptions = { cwd: ROOT, env: ENV, timeoutMs: 321, executor, ...overrides };
  return { calls, options };
}

test('reads the repository host through parseRepository with supplied execution options', async () => {
  const { calls, options } = setup([result(JSON.stringify({
    nameWithOwner: 'owner/repo', url: 'https://git.example.test:8443/owner/repo',
  }))]);
  assert.deepEqual(await readObservationRepo(options), { nameWithOwner: 'owner/repo', host: 'git.example.test:8443' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.command, 'gh');
  assert.deepEqual(calls[0]?.args, ['repo', 'view', '--json', 'nameWithOwner,url']);
  assert.equal(calls[0]?.options.cwd, ROOT);
  assert.equal(calls[0]?.options.env, ENV);
  assert.equal(calls[0]?.options.timeoutMs, 321);
  assert.deepEqual(parseRepository({ nameWithOwner: 'owner/repo', url: 'https://github.com/owner/repo' }), {
    nameWithOwner: 'owner/repo', host: 'github.com',
  });
});

test('requires a parsed repository host and hides failed response details', async () => {
  for (const response of [
    result(JSON.stringify({ nameWithOwner: 'owner/repo' })),
    result(''),
    result('PRIVATE_JSON'),
    result(JSON.stringify({ nameWithOwner: 'owner/repo', url: 'https://github.com/owner/repo' }), { exitCode: 1 }),
    result(JSON.stringify({ nameWithOwner: 'owner/repo', url: 'https://github.com/owner/repo' }), { signal: 'SIGTERM' }),
    result(JSON.stringify({ nameWithOwner: 'owner/repo', url: 'https://github.com/owner/repo' }), { timedOut: true }),
    result(JSON.stringify({ nameWithOwner: 'owner/repo', url: 'https://github.com/owner/repo' }), { stdoutTruncated: true }),
    new Error('PRIVATE_ERROR'),
  ]) {
    const { calls, options } = setup([response]);
    assert.equal(await readObservationRepo(options), undefined);
    assert.equal(calls.length, 1);
  }
});

test('sends one bounded GraphQL request with literal branch values and raw JSON output', async () => {
  const branch = 'release/"quoted" @ = b0';
  const { calls, options } = setup([result(JSON.stringify(REMOTE_JSON))]);
  assert.deepEqual(await readObservationGroup(REPO, [branch], options), REMOTE_JSON);
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call?.command, 'gh');
  assert.equal(call?.options.cwd, ROOT);
  assert.equal(call?.options.env, ENV);
  assert.equal(call?.options.timeoutMs, 321);
  assert.deepEqual(call?.args.slice(0, 4), ['api', 'graphql', '--hostname', 'git.example.test:8443']);
  assert.equal(call?.args.includes('-F'), false);
  assert.ok(call?.args.includes('-f'));
  assert.ok(call?.args.includes('b0=' + branch));
  const queryPair = call?.args.find(argument => argument.startsWith('query='));
  assert.ok(queryPair);
  const query = queryPair.slice('query='.length);
  assert.ok(query.includes('q0: pullRequests(first:2,headRefName:$b0) {nodes{...Pr} pageInfo{hasNextPage}}'));
  assert.ok(query.endsWith(PR_FRAGMENT));
});

test('generates dense q0 through q19 aliases and rejects invalid branch batches before IO', async () => {
  const branches = Array.from({ length: 20 }, (_, index) => `branch/${index}`);
  const { calls, options } = setup([result(JSON.stringify(REMOTE_JSON))]);
  assert.deepEqual(await readObservationGroup(REPO, branches, options), REMOTE_JSON);
  assert.equal(calls.length, 1);
  const queryPair = calls[0]?.args.find(argument => argument.startsWith('query='));
  assert.ok(queryPair);
  const query = queryPair.slice('query='.length);
  for (let index = 0; index < 20; index += 1) {
    assert.ok(query.includes(`q${index}: pullRequests(first:2,headRefName:$b${index}) {nodes{...Pr} pageInfo{hasNextPage}}`));
    assert.ok(query.includes(`$b${index}:String!`));
  }
  assert.equal((calls[0]?.args.filter(argument => argument === '-f').length ?? 0), 23);
  const sparse: string[] = [];
  sparse.length = 3;
  sparse[0] = 'branch/0';
  sparse[2] = 'branch/2';
  const invalidBatches: readonly (readonly string[])[] = [
    [],
    Array.from({ length: 21 }, (_, index) => `branch/${index}`),
    sparse,
    ['   '],
    ['branch\nname'],
  ];
  for (const invalid of invalidBatches) {
    const attempt = setup([]);
    assert.equal(await readObservationGroup(REPO, invalid, attempt.options), undefined);
    assert.equal(attempt.calls.length, 0);
  }
});

test('rejects every Unicode C1 control at any branch position before IO and allows visible Unicode', async () => {
  for (let codePoint = 0x80; codePoint <= 0x9f; codePoint += 1) {
    const control = String.fromCodePoint(codePoint);
    for (let branchIndex = 0; branchIndex < 3; branchIndex += 1) {
      for (const branch of [`${control}name`, `na${control}me`, `name${control}`]) {
        const branches = ['first', 'second', 'third'];
        branches[branchIndex] = branch;
        const attempt = setup([]);
        assert.equal(await readObservationGroup(REPO, branches, attempt.options), undefined);
        assert.equal(attempt.calls.length, 0);
      }
    }
  }
  const visibleUnicode = setup([result(JSON.stringify(REMOTE_JSON))]);
  assert.deepEqual(await readObservationGroup(REPO, ['branch/¡'], visibleUnicode.options), REMOTE_JSON);
  assert.equal(visibleUnicode.calls.length, 1);
});

test('rejects invalid host, timeout, and incomplete GraphQL transport without exposing payloads', async () => {
  for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const { calls, options } = setup([], { timeoutMs });
    assert.equal(await readObservationGroup(REPO, ['main'], options), undefined);
    assert.equal(calls.length, 0);
  }
  const invalidHost = setup([]);
  assert.equal(await readObservationGroup({ ...REPO, host: 'github.com\n--evil' }, ['main'], invalidHost.options), undefined);
  assert.equal(invalidHost.calls.length, 0);
  for (const response of [
    result('PRIVATE_JSON'),
    result(JSON.stringify(REMOTE_JSON), { exitCode: 2 }),
    result(JSON.stringify(REMOTE_JSON), { signal: 'SIGINT' }),
    result(JSON.stringify(REMOTE_JSON), { timedOut: true }),
    result(JSON.stringify(REMOTE_JSON), { stdoutTruncated: true }),
    new Error('PRIVATE_ERROR'),
  ]) {
    const attempt = setup([response]);
    assert.equal(await readObservationGroup(REPO, ['main'], attempt.options), undefined);
    assert.equal(attempt.calls.length, 1);
  }
});
