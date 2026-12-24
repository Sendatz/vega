import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter } from 'node:path';
import test from 'node:test';
import { initEmptyMainGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { tryExecGitSyncInProcess } from './core/git.js';
const mergeSha = 'a'.repeat(40);
const merged = { state: 'MERGED', mergeCommit: { oid: mergeSha }, baseRefName: 'main', changedFiles: 3 };
const passed = { name: 'build', status: 'completed', conclusion: 'success' };
const projection = '{total_count,check_runs:[.check_runs[] | {id,head_sha,name,status,conclusion,details_url}]}';

interface SetupOptions {
  readonly apiError?: string;
  readonly totalCount?: number;
  readonly parents?: readonly string[];
  readonly job?: object;
  readonly annotations?: readonly (readonly object[])[];
  readonly prError?: string;
  readonly repoError?: string;
}

let sharedWatchGhShim: string | undefined;

function ensureSharedWatchGhShim(): string {
  if (sharedWatchGhShim === undefined) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'svega-watch-gh-tpl-')));
    process.once('exit', () => {
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    });
    const shim = join(dir, 'gh');
    writeFileSync(shim, `#!/bin/sh
set -eu
dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
awk '
function esc(s) {
  gsub(/\\\\/, "\\\\\\\\", s); gsub(/"/, "\\\\\\"", s); gsub(/\\r/, "\\\\r", s); gsub(/\\n/, "\\\\n", s); gsub(/\\t/, "\\\\t", s);
  return "\\"" s "\\"";
}
BEGIN {
  printf "["
  for (i = 1; i < ARGC; i++) printf "%s%s", (i > 1 ? "," : ""), esc(ARGV[i])
  printf "]\\n"
  exit 0
}' "$@" >> "$dir/../gh.log"
if [ "\${1-}" = pr ]; then
  if [ -f "$dir/pr.err" ]; then cat "$dir/pr.err" >&2; exit 1; fi
  cat "$dir/pr.out"
  exit 0
fi
if [ "\${1-}" = repo ]; then
  if [ -f "$dir/repo.err" ]; then cat "$dir/repo.err" >&2; exit 1; fi
  cat "$dir/repo.out"
  exit 0
fi
if [ "\${1-}" = api ]; then
  has_commits=0; has_jobs=0; has_ann=0; is_proj=0; prev_jq=0
  for a in "$@"; do
    if [ "$prev_jq" = 1 ]; then
      [ "$a" = '${projection}' ] && is_proj=1
      prev_jq=0
    fi
    [ "$a" = --jq ] && prev_jq=1
    case "$a" in
      */commits/*) has_commits=1 ;;
      */actions/jobs/*) has_jobs=1 ;;
      */annotations\?*) has_ann=1 ;;
    esac
  done
  if [ "$has_commits" = 1 ]; then
    if [ -f "$dir/api.err" ]; then cat "$dir/api.err" >&2; exit 1; fi
    if [ "$is_proj" = 1 ]; then cat "$dir/commits.proj.out"; else cat "$dir/commits.raw.out"; fi
    exit 0
  fi
  if [ "$has_jobs" = 1 ]; then cat "$dir/job.out"; exit 0; fi
  if [ "$has_ann" = 1 ]; then cat "$dir/ann.out"; exit 0; fi
fi
printf 'unexpected gh call' >&2
exit 1
`);
    chmodSync(shim, 0o755);
    sharedWatchGhShim = shim;
  }
  return sharedWatchGhShim;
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
  initEmptyMainGitRepo(repo);
  if (options.prError !== undefined) writeFileSync(join(bin, 'pr.err'), options.prError);
  else writeFileSync(join(bin, 'pr.out'), JSON.stringify(pr));
  if (options.repoError !== undefined) writeFileSync(join(bin, 'repo.err'), options.repoError);
  else writeFileSync(join(bin, 'repo.out'), JSON.stringify({ nameWithOwner: 'owner/repo' }));
  if (options.apiError !== undefined) writeFileSync(join(bin, 'api.err'), options.apiError);
  let nextId = 1;
  const projLines: string[] = [];
  for (const page of pages) {
    const checkRuns = page.map((item) => {
      const rec = item as Record<string, unknown>;
      return {
        id: rec.id ?? nextId++,
        head_sha: rec.head_sha ?? mergeSha,
        name: rec.name,
        status: rec.status,
        conclusion: rec.conclusion,
        details_url: rec.details_url ?? null,
      };
    });
    projLines.push(JSON.stringify({ total_count: totalCount, check_runs: checkRuns }) + '\n');
  }
  writeFileSync(join(bin, 'commits.proj.out'), projLines.join(''));
  writeFileSync(join(bin, 'commits.raw.out'), JSON.stringify({ sha: mergeSha, parents: options.parents ?? ['b'.repeat(40)] }) + '\n');
  writeFileSync(join(bin, 'job.out'), JSON.stringify(job));
  writeFileSync(join(bin, 'ann.out'), JSON.stringify(annotations));
  symlinkSync(ensureSharedWatchGhShim(), join(bin, 'gh'));

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    PATH: `${bin}${delimiter}${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
  };
  const assertReadOnly = () => {
    const entries = readdirSync(repo);
    if (entries.length === 1 && entries[0] === '.git' && !existsSync(join(repo, '.git', 'index'))) return;
    const status = tryExecGitSyncInProcess(repo, ['status', '--porcelain', '--untracked-files=all'])
      ?? execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: repo, encoding: 'utf8' });
    assert.equal(status, '');
  };
  const run = async (...args: string[]) => {
    const result = await runCliInProcess(
      ['--cwd', repo, '--home', home, 'pr', 'watch-post-merge', ...args],
      { cwd: repo, env, timeoutMs: 60_000 },
    );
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

test('merge commit landings report the same verified or withheld revert with and without a feature recheck', async (t) => {
  const failing = [[{ ...passed, conclusion: 'failure' }]];
  const parents = ['b'.repeat(40), 'c'.repeat(40)];
  const known = setup(t, { ...merged, headRefOid: 'c'.repeat(40) }, failing, { parents });
  const unknown = setup(t, { ...merged, headRefOid: 'd'.repeat(40) }, failing, { parents });
  for (const flags of [[], ['--recheck-features']]) {
    const verified = await known.run('42', ...flags, '--json');
    assert.equal(verified.code, 1);
    assert.deepEqual(JSON.parse(verified.stdout).verdict.revertCommand, ['git', 'revert', '--no-edit', '-m', '1', mergeSha]);

    const withheld = await unknown.run('42', ...flags, '--json');
    assert.equal(withheld.code, 1);
    const { verdict } = JSON.parse(withheld.stdout);
    assert.equal(verdict.status, 'revert-recommended');
    assert.equal(verdict.revertCommand, undefined);
    const text = await unknown.run('42', ...flags);
    assert.equal(text.code, 1);
    assert.match(text.stdout, /revert command withheld/);
    assert.doesNotMatch(text.stdout, /git revert|Revert:/);
  }
  assert.match((await known.run('42')).stdout, new RegExp(`^Revert: git revert --no-edit -m 1 ${mergeSha}$`, 'm'));
});
