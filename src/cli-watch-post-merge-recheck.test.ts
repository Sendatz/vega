import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import test from 'node:test';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './core/git-operations.test.fixture.js';

const cleanGitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

function git(root: string, ...args: string[]): string {
  const fast = tryExecGitSyncInProcess(root, args, cleanGitEnv);
  if (fast !== undefined) return fast.trim();
  return execFileSync('git', args, { cwd: root, env: cleanGitEnv, encoding: 'utf8' }).trim();
}

function fixture(): { readonly root: string; readonly home: string; readonly cache: string; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), 'svega-watch-recheck-'));
  const root = join(base, 'repo');
  const home = join(base, 'home');
  const cache = join(base, 'cache');
  mkdirSync(root);
  mkdirSync(home);
  mkdirSync(cache);
  return { root, home, cache, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

function initializeRepository(root: string): string {
  initCommittedGitRepo(root, { 'base.txt': 'base\n' }, 'base');
  const firstParent = git(root, 'rev-parse', 'HEAD');
  writeFileSync(join(root, 'landed.txt'), 'landed\n');
  git(root, 'add', 'landed.txt');
  git(root, 'commit', '-qm', 'landed');
  const mergeCommit = git(root, 'rev-parse', 'HEAD');
  git(root, 'checkout', '-qb', 'later-main');
  writeFileSync(join(root, 'later.txt'), 'later main\n');
  git(root, 'add', 'later.txt');
  git(root, 'commit', '-qm', 'later main');
  return `${firstParent}:${mergeCommit}`;
}

function gh(root: string, response: string): void {
  const bin = join(root, '..', 'bin');
  mkdirSync(bin);
  const script = join(bin, 'gh');
  writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$GH_CALL_LOG"\ncase "$1" in\n  pr) printf '%s\\n' '${response}' ;;\n  repo) printf '%s\\n' '{"nameWithOwner":"test/repo"}' ;;\n  api) printf '%s\\n' 'unavailable' >&2; exit 1 ;;\n  *) exit 1 ;;\nesac\n`);
  chmodSync(script, 0o700);
}

function run(data: ReturnType<typeof fixture>, argv: readonly string[]) {
  return runCliInProcess(argv, {
    cwd: data.root,
    env: {
      ...process.env, HOME: data.home, SVEGA_CACHE_DIR: data.cache,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
      GH_CALL_LOG: join(data.root, '..', 'gh.calls'), PATH: `${join(data.root, '..', 'bin')}${delimiter}${process.env.PATH ?? ''}`,
    },
  });
}

test('recheck flags are limited to watch-post-merge and reject malformed invocation before GitHub access', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const calls: string[] = [];
  for (const argv of [
    ['pr', 'watch-post-merge', '42', '--recheck-features', '--recheck-features'],
    ['pr', 'watch-post-merge', '42', '--record-holds'],
    ['pr', 'watch-post-merge', '42', '--recheck-features', 'extra'],
    ['pr', 'list-reviews', '--recheck-features'],
  ]) {
    calls.push((await run(data, argv)).stderr);
  }
  assert.equal(calls.length, 4);
  assert.ok(calls.every((result) => result.includes('svega:')));
});

test('rechecks a known local landing commit even when check lookup is incomplete and main has advanced', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  const [firstParent, mergeCommit] = initializeRepository(data.root).split(':');
  assert.ok(firstParent);
  assert.ok(mergeCommit);
  gh(data.root, JSON.stringify({ state: 'MERGED', mergeCommit: { oid: mergeCommit }, baseRefName: 'main', changedFiles: 1 }));
  const originalStatus = git(data.root, 'status', '--porcelain');
  const outcome = await run(data, ['pr', 'watch-post-merge', '42', '--recheck-features', '--json']);
  assert.equal(outcome.status, 2, `${outcome.stdout}\n${outcome.stderr}`);
  const result: unknown = JSON.parse(outcome.stdout);
  assert.equal(typeof result, 'object');
  assert.ok(result !== null);
  assert.equal((result as { mergeCommitSha?: string }).mergeCommitSha, mergeCommit);
  assert.equal((result as { features?: { status?: string } }).features?.status, 'not-proven');
  assert.equal(git(data.root, 'status', '--porcelain'), originalStatus);
  assert.equal(git(data.root, 'rev-parse', 'HEAD'), git(data.root, 'rev-parse', 'later-main'));
  assert.equal(git(data.root, 'rev-parse', `${mergeCommit}^1`), firstParent);
  assert.deepEqual(readFileSync(join(data.root, '..', 'gh.calls'), 'utf8').trim().split('\n'), [
    'pr view 42 --json state,mergeCommit,baseRefName,changedFiles', 'repo view --json nameWithOwner',
    `api --paginate repos/test/repo/commits/${mergeCommit}/check-runs?filter=latest&per_page=100 --jq {total_count,check_runs:[.check_runs[] | {id,head_sha,name,status,conclusion,details_url}]}`,
  ]);
});

test('keeps an open pull request pending without reading checks or creating a recheck cache', async (t) => {
  const data = fixture();
  t.after(data.cleanup);
  initCommittedGitRepo(data.root, { 'base.txt': 'base\n' }, 'base');
  gh(data.root, JSON.stringify({ state: 'OPEN', mergeCommit: null, baseRefName: 'main', changedFiles: 1 }));
  const outcome = await run(data, ['pr', 'watch-post-merge', '42', '--recheck-features', '--json']);
  assert.equal(outcome.status, 2);
  assert.equal(JSON.parse(outcome.stdout).status, 'pending');
  assert.deepEqual(readFileSync(join(data.root, '..', 'gh.calls'), 'utf8').trim().split('\n'), [
    'pr view 42 --json state,mergeCommit,baseRefName,changedFiles',
  ]);
  assert.equal(git(data.root, 'status', '--porcelain'), '');
});
