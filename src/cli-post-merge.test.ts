import assert from 'node:assert/strict';
import test from 'node:test';
import { readCheckRuns, readLanding, verifyRevertCommand, type Gh, type Landing } from './cli-post-merge.js';
import { evaluatePostMergeWatch, type PostMergeCheckRun } from './core/post-merge-watch.js';

const sha = 'ab'.repeat(20);
const merged = { state: 'MERGED', mergeCommit: { oid: sha }, baseRefName: 'main', changedFiles: 3 };
const invalidShas = ['', 'abc123', 'z'.repeat(40), 'a'.repeat(41), 'a'.repeat(63), '0'.repeat(40), '0'.repeat(64)];
const repo = JSON.stringify({ nameWithOwner: 'test-org/repo.v2_1' });
const repoArgs = ['repo', 'view', '--json', 'nameWithOwner'];
const apiArgs = ['api', '--paginate', `repos/test-org/repo.v2_1/commits/${sha}/check-runs?filter=latest&per_page=100`, '--jq', '{total_count,check_runs:[.check_runs[] | {id,head_sha,name,status,conclusion,details_url}]}'];
const check = (patch: Record<string, unknown> = {}) => ({
  id: 7, head_sha: sha, name: 'build', status: 'completed', conclusion: 'success', details_url: null, ...patch,
});
const page = (runs: readonly unknown[], total = runs.length) => JSON.stringify({ total_count: total, check_runs: runs }) + '\n';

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
  const pages = page([check()], 2) + page([check({ id: 8, name: 'test', status: 'waiting', conclusion: null })], 2);
  const { gh, calls } = github(repo, pages);
  const result = await readCheckRuns(gh, sha);
  assert.deepEqual(result, { checks, problems: [] });
  assert.deepEqual(calls, [repoArgs, apiArgs]);
});

test('invalid commit IDs never reach the check-runs API', async () => {
  for (const oid of invalidShas) {
    const { gh, calls } = github(repo, '[]');
    const result = await readCheckRuns(gh, oid);
    assert.deepEqual(result.checks, []);
    assert.match(result.problems.join(' '), /\S/);
    assert.equal(calls.some(([command]) => command === 'api'), false);
  }
});

test('malformed repository names never reach the check-runs API', async () => {
  const names = [null, 3, '', '  ', 'owner', '/repo', 'owner/', 'a/b/c', 'a/.', 'a/..', '../repo', 'a/b?x', 'a/ b'];
  for (const response of ['{', 'null', '{}', ...names.map((nameWithOwner) => JSON.stringify({ nameWithOwner }))]) {
    const { gh, calls } = github(response, '[]');
    const result = await readCheckRuns(gh, sha);
    assert.deepEqual(result.checks, []);
    assert.match(result.problems.join(' '), /\S/);
    assert.deepEqual(calls, [repoArgs]);
  }
});

test('malformed repository JSON never echoes raw input and stops after one call', async () => {
  const { gh, calls } = github('REVIEW_RAW_SENTINEL');
  const result = await readCheckRuns(gh, sha);
  assert.deepEqual(result.checks, []);
  assert.equal(result.problems.join(' ').includes('REVIEW_RAW_SENTINEL'), false);
  assert.deepEqual(calls, [repoArgs]);
});

test('an empty check list is distinct from a failed lookup or malformed page', async () => {
  assert.deepEqual(await readCheckRuns(github(repo, page([])).gh, sha), { checks: [], problems: [] });
  for (const [{ gh }, reason] of [
    [github(new Error('repo unavailable')), /repo unavailable/],
    [github(repo, new Error('API unavailable')), /API unavailable/],
    [github(repo, '{'), /malformed or ambiguous check-run pages/],
  ] as const) {
    const result = await readCheckRuns(gh, sha);
    assert.deepEqual(result.checks, []);
    assert.match(result.problems.join(' '), reason);
  }
});

test('repository names with trailing newlines or delimiters never reach the check-runs API', async () => {
  for (const nameWithOwner of ['test-org/repo\n', 'test-org/repo\r', 'test-org/repo/extra', 'test-org/repo?x']) {
    const { gh, calls } = github(JSON.stringify({ nameWithOwner }), page([]));
    const result = await readCheckRuns(gh, sha);
    assert.deepEqual(result.checks, []);
    assert.equal(result.problems.length > 0, true);
    assert.deepEqual(calls, [repoArgs]);
  }
});

test('malformed or ambiguous pages return no checks and do no supplemental I/O', async () => {
  const invalidPages = [
    '', ' ', '{}\n', '{\n', page([check()], 2), page([check()], 0),
    page([check()], 1) + page([check({ id: 8 })], 3),
    page([check(), check({ id: 7, name: 'test' })], 2),
    page([check(), check({ id: 8, name: 'build' })], 2),
    page([check({ head_sha: 'cd'.repeat(20) })]),
    page([check({ id: 0 })]), page([check({ name: ' build' })]), page([check({ name: 'build\n' })]),
    page([check({ status: 'completed', conclusion: 3 })]), page([check({ status: 'queued', conclusion: 'success' })]),
    page([check({ status: 'in_progress', conclusion: 'failure' })]), page([check({ status: 'mystery', conclusion: null })]),
    page([check({ status: 'pending', conclusion: 'success' })]),
  ];
  for (const output of invalidPages) {
    const { gh, calls } = github(repo, output);
    const result = await readCheckRuns(gh, sha);
    assert.deepEqual(result.checks, []);
    assert.equal(result.problems.length > 0, true);
    assert.deepEqual(calls, [repoArgs, apiArgs]);
  }
});

test('cross-page duplicate identities and C1 names reject all pages before lookups', async () => {
  const cases: readonly [string, string][] = [
    [page([check()], 2), page([check({ id: 8 })], 2)],
    [page([check()], 2), page([check({ id: 7, name: 'test' })], 2)],
  ];
  for (const [first, second] of cases) {
    const { gh, calls } = github(repo, first + second);
    const result = await readCheckRuns(gh, sha);
    assert.deepEqual(result.checks, []);
    assert.equal(result.problems.length > 0, true);
    assert.deepEqual(calls, [repoArgs, apiArgs]);
  }

  const firstRuns = Array.from({ length: 100 }, (_, index) => check({
    id: index + 1, name: index === 0 ? 'cancelled' : `build-${index}`,
    conclusion: index === 0 ? 'cancelled' : 'success',
    details_url: index === 0 ? 'https://github.com/test-org/repo.v2_1/actions/runs/51/job/987' : null,
  }));
  const { gh, calls } = github(repo, page(firstRuns, 101) + page([check({ id: 101, name: 'bad\u0085name' })], 101));
  const result = await readCheckRuns(gh, sha);
  assert.deepEqual(result.checks, []);
  assert.equal(result.problems.length > 0, true);
  assert.deepEqual(calls, [repoArgs, apiArgs]);
});

test('different cross-page identities with normal Unicode names remain valid', async () => {
  const { gh } = github(repo,
    page([check({ name: 'build-日本語' })], 2) + page([check({ id: 8, name: 'test-✅' })], 2));
  assert.deepEqual(await readCheckRuns(gh, sha), {
    checks: [
      { name: 'build-日本語', status: 'completed', conclusion: 'success' },
      { name: 'test-✅', status: 'completed', conclusion: 'success' },
    ],
    problems: [],
  });
});

test('unknown conclusions stay unproven and waiting statuses map to queued', async () => {
  for (const status of ['waiting', 'requested', 'pending']) {
    const { gh } = github(repo, page([check({ status, conclusion: null })]));
    assert.deepEqual(await readCheckRuns(gh, sha), {
      checks: [{ name: 'build', status: 'queued', conclusion: null }], problems: [],
    });
  }
  const { gh } = github(repo, page([check({ conclusion: 'new_future_result' })]));
  assert.deepEqual(await readCheckRuns(gh, sha), {
    checks: [{ name: 'build', status: 'completed', conclusion: 'new_future_result' }], problems: [],
  });
});

test('cancelled checks use only allocation evidence bound to the page identity', async () => {
  const detailsUrl = 'https://github.com/test-org/repo.v2_1/actions/runs/51/job/987';
  const run = check({ conclusion: 'cancelled', details_url: detailsUrl });
  const job = {
    id: 987, run_id: 51, run_attempt: 2, name: 'build', head_sha: sha, status: 'completed', conclusion: 'cancelled',
    check_run_url: 'https://api.github.com/repos/test-org/repo.v2_1/check-runs/7', steps: [], runner_id: 0, runner_name: '',
  };
  const marker = { path: '.github', annotation_level: 'failure', message: 'The job was not acquired by Runner of type hosted even after multiple attempts' };
  const { gh, calls } = github(repo, page([run]), JSON.stringify(job), JSON.stringify([[marker]]));
  assert.deepEqual(await readCheckRuns(gh, sha), {
    checks: [{ name: 'build', status: 'completed', conclusion: 'cancelled', attempt: 2, stepCount: 0, allocationNotice: true }],
    problems: [],
  });
  assert.deepEqual(calls, [repoArgs, apiArgs, ['api', 'repos/test-org/repo.v2_1/actions/jobs/987'], ['api', '--paginate', '--slurp', 'repos/test-org/repo.v2_1/check-runs/7/annotations?per_page=100']]);
});

test('conflicting cancellation identity and missing details URL keep a plain cancellation', async () => {
  const detailsUrl = 'https://github.com/test-org/repo.v2_1/actions/runs/51/job/987';
  const run = check({ conclusion: 'cancelled', details_url: detailsUrl });
  const job = {
    id: 987, run_id: 51, run_attempt: 2, name: 'build', head_sha: sha, status: 'completed', conclusion: 'cancelled',
    check_run_url: 'https://api.github.com/repos/test-org/repo.v2_1/check-runs/7', steps: [], runner_id: 0, runner_name: '',
  };
  for (const patch of [{ head_sha: 'cd'.repeat(20) }, { name: 'other' }, { id: 988 }, { run_id: 52 }]) {
    const { gh, calls } = github(repo, page([run]), JSON.stringify({ ...job, ...patch }));
    assert.deepEqual(await readCheckRuns(gh, sha), {
      checks: [{ name: 'build', status: 'completed', conclusion: 'cancelled' }], problems: [],
    });
    assert.equal(calls.length, 3);
  }
  const noUrl = github(repo, page([check({ conclusion: 'cancelled' })]));
  assert.deepEqual(await readCheckRuns(noUrl.gh, sha), { checks: [{ name: 'build', status: 'completed', conclusion: 'cancelled' }], problems: [] });
  assert.deepEqual(noUrl.calls, [repoArgs, apiArgs]);
});

test('no step proof and assigned runner evidence preserve only the helper proof', async () => {
  const detailsUrl = 'https://github.com/test-org/repo.v2_1/actions/runs/51/job/987';
  const run = check({ conclusion: 'cancelled', details_url: detailsUrl });
  const job = {
    id: 987, run_id: 51, run_attempt: 2, name: 'build', head_sha: sha, status: 'completed', conclusion: 'cancelled',
    check_run_url: 'https://api.github.com/repos/test-org/repo.v2_1/check-runs/7', steps: [], runner_id: null, runner_name: null,
  };
  const noProof = github(repo, page([run]), JSON.stringify(job), new Error('annotations unavailable'));
  assert.deepEqual(await readCheckRuns(noProof.gh, sha), {
    checks: [{ name: 'build', attempt: 2, status: 'completed', conclusion: 'cancelled', stepCount: 0, allocationNotice: null }],
    problems: [],
  });
  const assigned = github(repo, page([run]), JSON.stringify({ ...job, runner_id: 17, runner_name: 'hosted' }));
  assert.deepEqual(await readCheckRuns(assigned.gh, sha), {
    checks: [{ name: 'build', attempt: 2, status: 'completed', conclusion: 'cancelled', stepCount: 0, allocationNotice: false }],
    problems: [],
  });
  assert.deepEqual(assigned.calls, [repoArgs, apiArgs, ['api', 'repos/test-org/repo.v2_1/actions/jobs/987']]);
});

const base = 'b'.repeat(40);
const head = 'c'.repeat(40);
const parentsArgs = ['api', `repos/test-org/repo.v2_1/commits/${sha}`, '--jq', '{sha,parents:[.parents[].sha]}'];
const headArgs = ['pr', 'view', '42', '--json', 'headRefOid'];
const commit = (parents: unknown, id: unknown = sha) => JSON.stringify({ sha: id, parents }) + '\n';
const verdictFor = (conclusion: string, releaseChecks: readonly string[] = []) => evaluatePostMergeWatch({
  mergeCommitSha: sha, prNumber: 42, branch: 'main', releaseChecks,
  checks: [{ name: 'build', status: conclusion === 'pending' ? 'queued' : 'completed', conclusion: conclusion === 'pending' ? null : conclusion }],
});

test('a one-parent landing keeps the plain revert command without reading the pull request head', async () => {
  const { gh, calls } = github(repo, commit([base]));
  const verdict = verdictFor('failure');
  assert.deepEqual(await verifyRevertCommand(gh, 42, sha, verdict), verdict);
  assert.deepEqual(verdict.revertCommand, ['git', 'revert', '--no-edit', sha]);
  assert.deepEqual(calls, [repoArgs, parentsArgs]);
});

test('a merge of the pull request head reverts against the first parent', async () => {
  const { gh, calls } = github(repo, commit([base, head]), JSON.stringify({ headRefOid: head }));
  const verdict = verdictFor('failure');
  assert.deepEqual(await verifyRevertCommand(gh, 42, sha, verdict), {
    ...verdict, revertCommand: ['git', 'revert', '--no-edit', '-m', '1', sha],
  });
  assert.deepEqual(calls, [repoArgs, parentsArgs, headArgs]);
});

test('unverified parents withhold the revert command, keep the failure and hide GitHub output', async () => {
  const pr = JSON.stringify({ headRefOid: head });
  const leak = 'diagnostic-sentinel';
  const cases: readonly (readonly (string | Error)[])[] = [
    [new Error(leak)], [leak], [JSON.stringify({ nameWithOwner: `../${leak}` })],
    [repo, new Error(leak)], [repo, ''], [repo, leak], [repo, '[]'], [repo, commit([base]) + commit([base])],
    [repo, commit([base], base)], [repo, commit([base], sha.slice(0, 12))], [repo, commit(undefined)], [repo, commit(base)],
    [repo, commit([])], [repo, commit([leak])], [repo, commit([null])], [repo, commit([{ sha: base }])],
    [repo, commit([base.slice(0, 12)])], [repo, commit(['b'.repeat(64)])], [repo, commit([sha])],
    [repo, commit([base, head, 'd'.repeat(40)]), pr], [repo, commit([base, leak]), pr],
    [repo, commit([head, head]), pr], [repo, commit([sha, head]), pr], [repo, commit([head, base]), pr],
    [repo, commit([base, head]), new Error(leak)], [repo, commit([base, head]), leak],
    [repo, commit([base, head]), '{}'], [repo, commit([base, head]), JSON.stringify({ headRefOid: 'd'.repeat(40) })],
  ];
  const verdict = verdictFor('failure');
  const { revertCommand, ...advice } = verdict;
  assert.ok(revertCommand);
  for (const responses of cases) {
    const result = await verifyRevertCommand(github(...responses).gh, 42, sha, verdict);
    assert.deepEqual(result, {
      ...advice, summary: `${verdict.summary}; revert command withheld: the merge commit's parents could not be verified, review it manually`,
    }, String(responses.at(-1)));
  }
});

test('verdicts without a revert command make no parent reads', async () => {
  for (const verdict of [verdictFor('success'), verdictFor('pending'), verdictFor('failure', ['build'])]) {
    const { gh, calls } = github();
    assert.equal(await verifyRevertCommand(gh, 42, sha, verdict), verdict);
    assert.deepEqual(calls, []);
  }
});
