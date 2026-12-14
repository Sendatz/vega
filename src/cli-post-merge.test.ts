import assert from 'node:assert/strict';
import test from 'node:test';
import { readCheckRuns, readLanding, type Gh, type Landing } from './cli-post-merge.js';
import type { PostMergeCheckRun } from './core/post-merge-watch.js';

const sha = 'ab'.repeat(20);
const merged = { state: 'MERGED', mergeCommit: { oid: sha }, baseRefName: 'main', changedFiles: 3 };
const invalidShas = ['', 'abc123', 'z'.repeat(40), 'a'.repeat(41), 'a'.repeat(63), '0'.repeat(40), '0'.repeat(64)];
const repo = JSON.stringify({ nameWithOwner: 'test-org/repo.v2_1' });
const repoArgs = ['repo', 'view', '--json', 'nameWithOwner'];

function github(...responses: (string | Error)[]) {
  const calls: string[][] = [];
  const gh: Gh = async (...args) => {
    calls.push(args);
    const response = responses.shift();
    if (response === undefined) throw new Error('Unexpected GitHub call');
    if (response instanceof Error) throw response;
    return response;
  };
  return { gh, calls };
}

test('only OPEN and CLOSED pull requests are pending, even with a merge commit', async () => {
  for (const state of ['OPEN', 'CLOSED']) {
    const { gh, calls } = github(JSON.stringify({ ...merged, state }));
    assert.deepEqual(await readLanding(gh, 42), { kind: 'open', state });
    assert.deepEqual(calls, [['pr', 'view', '42', '--json', 'state,mergeCommit,baseRefName,changedFiles']]);
  }
});

test('merged pull requests preserve the branch and file count and normalize full commit IDs', async () => {
  for (const oid of [sha.toUpperCase(), 'F'.repeat(64)]) {
    for (const changedFiles of [0, 3, Number.MAX_SAFE_INTEGER]) {
      const { gh } = github(JSON.stringify({ ...merged, mergeCommit: { oid }, changedFiles }));
      assert.deepEqual(await readLanding(gh, 42), {
        kind: 'merged', mergeCommitSha: oid.toLowerCase(), branch: 'main', changedFiles,
      });
    }
  }
});

test('a missing branch or invalid file count leaves the other merge evidence intact', async () => {
  for (const changedFiles of [undefined, null, '3', false, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const { gh } = github(JSON.stringify({ ...merged, changedFiles }));
    assert.deepEqual(await readLanding(gh, 42), {
      kind: 'merged', mergeCommitSha: sha, branch: 'main', changedFiles: undefined,
    });
  }
  for (const baseRefName of [undefined, null, '', ' \t', 42]) {
    const { gh } = github(JSON.stringify({ ...merged, baseRefName }));
    assert.deepEqual(await readLanding(gh, 42), {
      kind: 'merged', mergeCommitSha: sha, branch: undefined, changedFiles: 3,
    });
  }
});

test('unreadable or malformed pull requests and unknown states explain why landing is unknown', async () => {
  const invalidCommits = [undefined, null, {}, sha, ...[42, ...invalidShas].map((oid) => ({ oid }))];
  const invalidStates = [undefined, null, 42, 'merged', 'UNKNOWN', ''];
  for (const response of [
    new Error('PR unavailable'), '{', 'null', '[]',
    ...invalidStates.map((state) => JSON.stringify({ ...merged, state })),
    ...invalidCommits.map((mergeCommit) => JSON.stringify({ ...merged, mergeCommit })),
  ]) {
    const landing: Landing = await readLanding(github(response).gh, 42);
    assert.equal(landing.kind, 'unknown');
    assert.match(landing.reason, /\S/);
    if (response instanceof Error) assert.match(landing.reason, /PR unavailable/);
  }
});

test('check runs use the paginated projection and pass all pages to the caller once', async () => {
  const checks: readonly PostMergeCheckRun[] = [
    { name: 'build', status: 'completed', conclusion: 'success' },
    { name: 'test', status: 'queued', conclusion: null },
  ];
  const pages = checks.map((check) => JSON.stringify([check]) + '\n').join('');
  const { gh, calls } = github(repo, pages);
  const inputs: string[] = [];
  const result = await readCheckRuns(gh, sha, (stdout) => {
    inputs.push(stdout);
    return checks;
  });
  assert.deepEqual(result, { checks, problems: [] });
  assert.deepEqual(inputs, [pages]);
  assert.deepEqual(calls, [
    repoArgs,
    ['api', '--paginate', `repos/test-org/repo.v2_1/commits/${sha}/check-runs`, '--jq', '[.check_runs[] | {name, status, conclusion}]'],
  ]);
});

test('invalid commit IDs never reach the check-runs API', async () => {
  for (const oid of invalidShas) {
    const { gh, calls } = github(repo, '[]');
    const result = await readCheckRuns(gh, oid, () => []);
    assert.deepEqual(result.checks, []);
    assert.match(result.problems.join(' '), /\S/);
    assert.equal(calls.some(([command]) => command === 'api'), false);
  }
});

test('malformed repository names never reach the check-runs API', async () => {
  const names = [null, 3, '', '  ', 'owner', '/repo', 'owner/', 'a/b/c', 'a/.', 'a/..', '../repo', 'a/b?x', 'a/ b'];
  for (const response of ['{', 'null', '{}', ...names.map((nameWithOwner) => JSON.stringify({ nameWithOwner }))]) {
    const { gh, calls } = github(response, '[]');
    const result = await readCheckRuns(gh, sha, () => []);
    assert.deepEqual(result.checks, []);
    assert.match(result.problems.join(' '), /\S/);
    assert.deepEqual(calls, [repoArgs]);
  }
});

test('an empty check list is distinct from a failed lookup or malformed page', async () => {
  assert.deepEqual(await readCheckRuns(github(repo, '[]').gh, sha, () => []), { checks: [], problems: [] });
  for (const [{ gh }, reason] of [
    [github(new Error('repo unavailable')), /repo unavailable/],
    [github(repo, new Error('API unavailable')), /API unavailable/],
    [github(repo, '{'), /bad page/],
  ] as const) {
    const result = await readCheckRuns(gh, sha, () => { throw new Error('bad page'); });
    assert.deepEqual(result.checks, []);
    assert.match(result.problems.join(' '), reason);
  }
});
