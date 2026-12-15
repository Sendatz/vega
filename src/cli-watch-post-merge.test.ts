import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
const mergeSha = 'a'.repeat(40);
const merged = { state: 'MERGED', mergeCommit: { oid: mergeSha }, baseRefName: 'main', changedFiles: 3 };
const passed = { name: 'build', status: 'completed', conclusion: 'success' };
const projection = '{total_count,check_runs:[.check_runs[] | {id,head_sha,name,status,conclusion,details_url}]}';

interface SetupOptions {
  readonly apiError?: string;
  readonly totalCount?: number;
  readonly job?: object;
  readonly annotations?: readonly (readonly object[])[];
  readonly prError?: string;
  readonly repoError?: string;
}

function setup(t: test.TestContext, pr: object, pages: readonly (readonly object[])[], options: SetupOptions = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-watch-post-merge-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const ghLog = join(root, 'gh.log');
  const job = options.job ?? {};
  const annotations = options.annotations ?? [];
  const totalCount = options.totalCount ?? pages.reduce((total, page) => total + page.length, 0);
  for (const dir of [repo, home, bin]) mkdirSync(dir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
const args = process.argv.slice(2);
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify(args) + '\\n');
const fail = (body) => { process.stderr.write(body); process.exit(1); };
if (args[0] === 'pr') ${options.prError === undefined
    ? `process.stdout.write(${JSON.stringify(JSON.stringify(pr))});`
    : `fail(${JSON.stringify(options.prError)});`}
else if (args[0] === 'repo') ${options.repoError === undefined
    ? "process.stdout.write(JSON.stringify({ nameWithOwner: 'owner/repo' }));"
    : `fail(${JSON.stringify(options.repoError)});`}
else if (args[0] === 'api' && args.some((part) => part.includes('/commits/'))) {
  ${options.apiError === undefined ? '' : `fail(${JSON.stringify(options.apiError)});`}
  const projected = args[args.indexOf('--jq') + 1] === ${JSON.stringify(projection)};
  const pages = ${JSON.stringify(pages)};
  let id = 1;
  for (const page of pages) {
    const checkRuns = page.map((run) => ({
      id: run.id ?? id++, head_sha: run.head_sha ?? ${JSON.stringify(mergeSha)}, name: run.name,
      status: run.status, conclusion: run.conclusion, details_url: run.details_url ?? null,
    }));
    const output = projected ? { total_count: ${totalCount}, check_runs: checkRuns } : page;
    process.stdout.write(JSON.stringify(output) + '\\n');
  }
} else if (args[0] === 'api' && args.some((part) => part.includes('/actions/jobs/'))) {
  process.stdout.write(JSON.stringify(${JSON.stringify(job)}));
} else if (args[0] === 'api' && args.some((part) => part.includes('/annotations?'))) {
  process.stdout.write(JSON.stringify(${JSON.stringify(annotations)}));
} else fail('unexpected gh call');
`, { mode: 0o755 });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    PATH: `${bin}${delimiter}${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
  };
  const assertReadOnly = () => assert.equal(execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: repo, encoding: 'utf8' }), '');
  const run = async (...args: string[]) => {
    let result: { readonly code: number | string; readonly stdout: string; readonly stderr: string };
    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath, [cli, '--cwd', repo, '--home', home, 'pr', 'watch-post-merge', ...args], { cwd: repo, env, timeout: 60_000 },
      );
      result = { code: 0, stdout, stderr };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      result = { code: failed.code ?? 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
    }
    assertReadOnly();
    return result;
  };
  const ghCalls = () => readFileSync(ghLog, 'utf8').trim().split('\n');
  const calls = () => ghCalls().filter((line) => line !== '').map((line) => JSON.parse(line));
  return { run, ghCalls: calls, assertReadOnly };
}

test('merged PR with passing checks is healthy', async (t) => {
  const watch = setup(t, merged, [[passed]]);

  const result = await watch.run('42', '--json');
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.equal(report.prNumber, 42);
  assert.equal(report.mergeCommitSha, mergeSha);
  assert.equal(report.branch, 'main');
  assert.equal(report.verdict.status, 'healthy');
  assert.deepEqual(watch.ghCalls(), [
    ['pr', 'view', '42', '--json', 'state,mergeCommit,baseRefName,changedFiles'],
    ['repo', 'view', '--json', 'nameWithOwner'],
    ['api', '--paginate', `repos/owner/repo/commits/${mergeSha}/check-runs?filter=latest&per_page=100`, '--jq', projection],
  ]);
  const text = await watch.run('42');
  assert.equal(text.code, 0, `${text.stdout}\n${text.stderr}`);
  assert.match(text.stdout, /all checks passed/);
  assert.doesNotMatch(text.stdout, /Revert:/);
  watch.assertReadOnly();
});

test('merged PR with a failing check recommends a revert', async (t) => {
  const watch = setup(t, merged, [[passed, { name: 'test', status: 'completed', conclusion: 'failure' }]]);

  const result = await watch.run('42', '--json');
  assert.equal(result.code, 1, `${result.stdout}\n${result.stderr}`);
  const { verdict } = JSON.parse(result.stdout);
  assert.equal(verdict.status, 'revert-recommended');
  assert.deepEqual(verdict.revertCommand, ['git', 'revert', '--no-edit', mergeSha]);

  const text = await watch.run('42');
  assert.equal(text.code, 1, `${text.stdout}\n${text.stderr}`);
  assert.match(text.stdout, new RegExp(`^Revert: git revert --no-edit ${mergeSha}$`, 'm'));
});

test('unmerged PR is pending without querying checks', async (t) => {
  const watch = setup(t, { state: 'OPEN', mergeCommit: null, baseRefName: 'main' }, []);

  const result = await watch.run('42', '--json');
  assert.equal(result.code, 2, `${result.stdout}\n${result.stderr}`);
  assert.deepEqual(JSON.parse(result.stdout), {
    prNumber: 42, status: 'pending', summary: 'PR #42 is not merged yet (state: OPEN).',
  });
  assert.equal(watch.ghCalls().length, 1);
  const text = await watch.run('42');
  assert.equal(text.code, 2);
  assert.equal(text.stdout, 'PR #42 is not merged yet (state: OPEN).\n');
  assert.deepEqual(watch.ghCalls(), [
    ['pr', 'view', '42', '--json', 'state,mergeCommit,baseRefName,changedFiles'],
    ['pr', 'view', '42', '--json', 'state,mergeCommit,baseRefName,changedFiles'],
  ]);
  watch.assertReadOnly();
});

test('check-run pages are combined and a missing expected check stays pending', async (t) => {
  const watch = setup(t, merged, [[passed], [{ name: 'lint', status: 'completed', conclusion: 'success' }]]);

  const present = await watch.run('42', '--expected-check', 'build', '--expected-check', 'lint', '--json');
  assert.equal(present.code, 0, `${present.stdout}\n${present.stderr}`);
  assert.equal(JSON.parse(present.stdout).verdict.status, 'healthy');

  const missing = await watch.run('42', '--expected-check', 'deploy', '--json');
  assert.equal(missing.code, 2, `${missing.stdout}\n${missing.stderr}`);
  assert.equal(JSON.parse(missing.stdout).verdict.status, 'pending');
});

test('large check-run bodies are projected away across pages', async (t) => {
  const checks = Array.from({ length: 31 }, (_, index) => ({
    ...passed, name: `check-${index}`, output: { summary: 'x'.repeat(40 * 1024) },
  }));
  const watch = setup(t, merged, [checks.slice(0, 30), checks.slice(30)]);

  const result = await watch.run('42', '--json');
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(JSON.parse(result.stdout).verdict.status, 'healthy');
});

test('release-only failure is investigate-release without a revert command', async (t) => {
  const watch = setup(t, merged, [[passed, { name: 'publish', status: 'completed', conclusion: 'failure' }]]);

  const result = await watch.run('42', '--expected-check', 'build', '--release-check', 'publish', '--json');
  assert.equal(result.code, 1, `${result.stdout}\n${result.stderr}`);
  const { verdict } = JSON.parse(result.stdout);
  assert.equal(verdict.status, 'investigate-release');
  assert.deepEqual(verdict.failedChecks, ['publish']);
  assert.equal(verdict.revertBranch, undefined);
  assert.equal(verdict.revertCommand, undefined);
  const text = await watch.run('42', '--release-check', 'publish');
  assert.equal(text.code, 1);
  assert.doesNotMatch(text.stdout, /Revert:/);
  assert.match(text.stdout, /investigate the release/);
  watch.assertReadOnly();
});

test('mixed failures keep the revert recommendation and absent release check is not required', async (t) => {
  const mixed = setup(t, merged, [[{ ...passed, conclusion: 'failure' }, { name: 'publish', status: 'completed', conclusion: 'failure' }]]);
  const failed = await mixed.run('42', '--expected-check', 'build', '--release-check', 'publish', '--json');
  assert.equal(failed.code, 1);
  assert.equal(JSON.parse(failed.stdout).verdict.status, 'revert-recommended');

  const absent = setup(t, merged, [[passed]]);
  const ok = await absent.run('42', '--expected-check', 'build', '--release-check', 'publish', '--json');
  assert.equal(ok.code, 0, `${ok.stdout}\n${ok.stderr}`);
  assert.equal(JSON.parse(ok.stdout).verdict.status, 'healthy');
});

test('repeated release-check flags are accepted and overlap with expected checks is rejected', async (t) => {
  const watch = setup(t, merged, [[passed, { name: 'publish', status: 'completed', conclusion: 'failure' }, { name: 'npm', status: 'completed', conclusion: 'failure' }]]);
  const repeated = await watch.run('42', '--release-check', 'publish', '--release-check', 'npm', '--json');
  assert.equal(JSON.parse(repeated.stdout).verdict.status, 'investigate-release');

  const overlap = await watch.run('42', '--expected-check', 'build', '--release-check', 'build', '--json');
  assert.notEqual(overlap.code, 0);
  assert.match(overlap.stderr, /--release-check must not repeat --expected-check: build/);
});

test('a cancelled check with the exact allocation annotation stays pending without raw annotation text', async (t) => {
  const detailsUrl = 'https://github.com/owner/repo/actions/runs/51/job/987';
  const checkRun = { ...passed, conclusion: 'cancelled', details_url: detailsUrl };
  const job = {
    id: 987, run_id: 51, run_attempt: 2, name: 'build', head_sha: mergeSha,
    status: 'completed', conclusion: 'cancelled',
    check_run_url: 'https://api.github.com/repos/owner/repo/check-runs/1', steps: [], runner_id: 0, runner_name: '',
  };
  const marker = {
    path: '.github', annotation_level: 'failure',
    message: 'The job was not acquired by Runner of type hosted even after multiple attempts',
  };
  const watch = setup(t, merged, [[checkRun]], { job, annotations: [[marker]] });

  const result = await watch.run('42', '--expected-check', 'build', '--json');
  assert.equal(result.code, 2, `${result.stdout}\n${result.stderr}`);
  const { verdict } = JSON.parse(result.stdout);
  assert.equal(verdict.status, 'pending');
  assert.deepEqual(verdict.causes.notAllocated, ['build']);
  assert.match(verdict.summary, /not allocated: build/);
  assert.doesNotMatch(result.stdout, /The job was not acquired/);
  assert.deepEqual(watch.ghCalls(), [
    ['pr', 'view', '42', '--json', 'state,mergeCommit,baseRefName,changedFiles'],
    ['repo', 'view', '--json', 'nameWithOwner'],
    ['api', '--paginate', `repos/owner/repo/commits/${mergeSha}/check-runs?filter=latest&per_page=100`, '--jq', projection],
    ['api', 'repos/owner/repo/actions/jobs/987'],
    ['api', '--paginate', '--slurp', 'repos/owner/repo/check-runs/1/annotations?per_page=100'],
  ]);
  const text = await watch.run('42', '--expected-check', 'build');
  assert.equal(text.code, 2, `${text.stdout}\n${text.stderr}`);
  assert.match(text.stdout, /not allocated: build/);
  assert.doesNotMatch(text.stdout, /The job was not acquired/);
  watch.assertReadOnly();
});

test('an unverified cancellation stays pending and does not query allocation endpoints', async (t) => {
  const watch = setup(t, merged, [[{ ...passed, conclusion: 'cancelled' }]]);

  const result = await watch.run('42', '--json');
  assert.equal(result.code, 2, `${result.stdout}\n${result.stderr}`);
  const { verdict } = JSON.parse(result.stdout);
  assert.equal(verdict.status, 'pending');
  assert.deepEqual(verdict.causes.unproven, ['build']);
  assert.equal(watch.ghCalls().length, 3);
  assert.deepEqual(watch.ghCalls()[2], [
    'api', '--paginate', `repos/owner/repo/commits/${mergeSha}/check-runs?filter=latest&per_page=100`, '--jq', projection,
  ]);
  const text = await watch.run('42');
  assert.equal(text.code, 2, `${text.stdout}\n${text.stderr}`);
  assert.match(text.stdout, /unproven: build/);
  assert.doesNotMatch(text.stdout, /Revert:/);
  assert.deepEqual(watch.ghCalls().slice(3), [
    ['pr', 'view', '42', '--json', 'state,mergeCommit,baseRefName,changedFiles'],
    ['repo', 'view', '--json', 'nameWithOwner'],
    ['api', '--paginate', `repos/owner/repo/commits/${mergeSha}/check-runs?filter=latest&per_page=100`, '--jq', projection],
  ]);
  watch.assertReadOnly();
});

test('check lookup failure returns a generic pending verdict without leaking diagnostics', async (t) => {
  const watch = setup(t, merged, [[passed]], { apiError: 'diagnostic-sentinel: private service response' });

  const result = await watch.run('42', '--expected-check', 'build', '--json');
  assert.equal(result.code, 2, `${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.equal(report.verdict.status, 'pending');
  assert.match(report.verdict.summary, /lookup/);
  assert.doesNotMatch(result.stdout + result.stderr, /diagnostic-sentinel|private service response/);
  assert.deepEqual(watch.ghCalls(), [
    ['pr', 'view', '42', '--json', 'state,mergeCommit,baseRefName,changedFiles'],
    ['repo', 'view', '--json', 'nameWithOwner'],
    ['api', '--paginate', `repos/owner/repo/commits/${mergeSha}/check-runs?filter=latest&per_page=100`, '--jq', projection],
  ]);
  const text = await watch.run('42', '--expected-check', 'build');
  assert.equal(text.code, 2);
  assert.match(text.stdout, /lookup incomplete/);
  assert.doesNotMatch(text.stdout + text.stderr, /diagnostic-sentinel|private service response|Revert:/);
  assert.deepEqual(watch.ghCalls().slice(3), [
    ['pr', 'view', '42', '--json', 'state,mergeCommit,baseRefName,changedFiles'],
    ['repo', 'view', '--json', 'nameWithOwner'],
    ['api', '--paginate', `repos/owner/repo/commits/${mergeSha}/check-runs?filter=latest&per_page=100`, '--jq', projection],
  ]);
  watch.assertReadOnly();
});

test('ambiguous and foreign-SHA check pages return pending without more lookups', async (t) => {
  for (const pages of [
    [[passed, { ...passed, name: 'test', id: 1 }]],
    [[{ ...passed, head_sha: 'b'.repeat(40) }]],
  ]) {
    const watch = setup(t, merged, pages);
    const result = await watch.run('42', '--json');
    assert.equal(result.code, 2, `${result.stdout}\n${result.stderr}`);
    assert.equal(JSON.parse(result.stdout).verdict.status, 'pending');
    assert.equal(watch.ghCalls().length, 3);
    const text = await watch.run('42');
    assert.equal(text.code, 2);
    assert.match(text.stdout, /lookup incomplete/);
    assert.doesNotMatch(text.stdout, /Revert:/);
    assert.equal(watch.ghCalls().length, 6);
    watch.assertReadOnly();
  }
});

test('unknown landing and a merged pull request without a branch are safe pending reports', async (t) => {
  for (const [pr, options] of [
    [{}, {}], [{ state: 'CANCELLED', mergeCommit: null }, {}], [{ ...merged, baseRefName: '  ' }, {}],
    [merged, { prError: 'diagnostic-sentinel: private pull request response' }],
  ] as const) {
    const watch = setup(t, pr, [[passed]], options);
    const result = await watch.run('42', '--json');
    assert.equal(result.code, 2, `${result.stdout}\n${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stdout), {
      prNumber: 42, status: 'pending', summary: 'PR #42 landing state could not be verified.',
    });
    assert.equal(watch.ghCalls().length, 1);
    assert.doesNotMatch(result.stdout + result.stderr, /CANCELLED|diagnostic|owner\/repo/);
    const text = await watch.run('42');
    assert.equal(text.code, 2);
    assert.equal(text.stdout, 'PR #42 landing state could not be verified.\n');
    watch.assertReadOnly();
  }
});

test('repository lookup failure returns pending without leaking diagnostics or reading checks', async (t) => {
  const watch = setup(t, merged, [[passed]], { repoError: 'diagnostic-sentinel: private repository response' });

  const result = await watch.run('42', '--json');
  assert.equal(result.code, 2, `${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.equal(report.verdict.status, 'pending');
  assert.match(report.verdict.summary, /lookup incomplete/);
  assert.doesNotMatch(result.stdout + result.stderr, /diagnostic-sentinel|private repository response|Revert:/);
  assert.deepEqual(watch.ghCalls(), [
    ['pr', 'view', '42', '--json', 'state,mergeCommit,baseRefName,changedFiles'],
    ['repo', 'view', '--json', 'nameWithOwner'],
  ]);
  watch.assertReadOnly();
});

test('closed PRs retain the open pending report and exit code', async (t) => {
  const watch = setup(t, { state: 'CLOSED', mergeCommit: null, baseRefName: 'main' }, []);

  const result = await watch.run('42', '--json');
  assert.equal(result.code, 2, `${result.stdout}\n${result.stderr}`);
  assert.deepEqual(JSON.parse(result.stdout), {
    prNumber: 42, status: 'pending', summary: 'PR #42 is not merged yet (state: CLOSED).',
  });
  const text = await watch.run('42');
  assert.equal(text.code, 2);
  assert.equal(text.stdout, 'PR #42 is not merged yet (state: CLOSED).\n');
  assert.deepEqual(watch.ghCalls(), [
    ['pr', 'view', '42', '--json', 'state,mergeCommit,baseRefName,changedFiles'],
    ['pr', 'view', '42', '--json', 'state,mergeCommit,baseRefName,changedFiles'],
  ]);
  watch.assertReadOnly();
});
