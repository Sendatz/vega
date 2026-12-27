import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { execGit, tryCommitAllLooseSync, tryExecGitSyncInProcess, tryListWorktreeFilesFast } from './git.js';
import { withAmbientEnv } from './signing-env.js';

const tracked = 'a/tracked.txt';
const ignored = 'a/ignored.txt';
const visible = 'visible.txt';
const excluding = '[core] excludesFile = ../rules\n';
const extension = '[extensions]\n\tworktreeConfig = true\n';

function place(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  utimesSync(path, 1_700_000_000, 1_700_000_000);
}

function makeFixture(t: TestContext, settings: NodeJS.ProcessEnv = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-repo-staging-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  for (const dir of [repo, home]) mkdirSync(dir);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    ...settings,
  };
  const git = (...args: string[]) => tryExecGitSyncInProcess(repo, args, env);
  const commitTracked = () => git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qam', 'save');
  assert.notEqual(git('init', '-q', '-b', 'main'), undefined);
  place(join(repo, tracked), 'one\n');
  assert.equal(git('add', '--', tracked), '');
  assert.equal(commitTracked(), '');
  place(join(repo, tracked), 'one\ntwo\n');
  for (const path of [ignored, visible]) place(join(repo, path), 'one\n');
  place(join(root, 'rules'), 'a/\n');
  place(join(root, 'settings'), excluding);
  const config = join(repo, '.git', 'config');
  const stored = () => ({
    index: readFileSync(join(repo, '.git', 'index')),
    head: readFileSync(join(repo, '.git', 'refs', 'heads', 'main'), 'utf8'),
    objects: readdirSync(join(repo, '.git', 'objects'), { recursive: true }).map(String).sort(),
  });
  const commitAll = () => withAmbientEnv(env, () => tryCommitAllLooseSync(repo, { message: 'save' }));
  const assertDeferred = (label: string): void => {
    const before = stored();
    for (const args of [['--', ignored], ['--', tracked], ['a'], ['-A']]) {
      assert.equal(git('add', ...args), undefined, `${label}: add ${args.join(' ')}`);
    }
    assert.equal(commitAll(), undefined, `${label}: commit`);
    assert.deepEqual(stored(), before, label);
  };
  return {
    repo,
    config,
    base: readFileSync(config, 'utf8'),
    worktreeConfig: join(repo, '.git', 'config.worktree'),
    git,
    commitTracked,
    commitAll,
    stored,
    assertDeferred,
    addAllAsync: () => withAmbientEnv(env, () => execGit(repo, ['add', '-A'])),
    staged: () => withAmbientEnv(env, () => tryListWorktreeFilesFast(repo, 'tracked')),
  };
}

test('an exclusion setting added by an edit of equal length and time leaves staging and commits to native Git', (t) => {
  for (const edit of [excluding, '[user] [core] excludesFile = ../rules\n', '[include] path = ../../settings\n', extension]) {
    const { config, base, worktreeConfig, git, assertDeferred } = makeFixture(t);
    place(worktreeConfig, excluding);
    place(config, `${base}#${'x'.repeat(edit.length - 2)}\n`);
    assert.notEqual(git('status', '--porcelain', '-z', '--untracked-files=all'), undefined, edit);
    place(config, `${base}${edit}`);
    assertDeferred(edit);
  }
});

test('forced adds and tracked changes stay in process beside an exclusion setting', async (t) => {
  const { repo, config, base, git, commitTracked, stored, addAllAsync, staged } = makeFixture(t);
  place(config, `${base}${excluding}`);
  assert.equal(git('add', '-u'), '');
  assert.deepEqual(await staged(), [tracked]);
  assert.equal(git('add', '-f', '--', ignored), '');
  assert.deepEqual(await staged(), [ignored, tracked]);
  const { head } = stored();
  assert.equal(commitTracked(), '');
  assert.notEqual(stored().head, head);
  assert.deepEqual(await staged(), [ignored, tracked]);

  rmSync(join(repo, visible));
  place(join(repo, tracked), 'three\n');
  const { index } = stored();
  assert.equal(await addAllAsync(), '');
  assert.notDeepEqual(stored().index, index);
  assert.deepEqual(await staged(), [ignored, tracked]);
});

test('worktree settings affect staging only when enabled and able to exclude paths', async (t) => {
  const fixture = makeFixture(t, {
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.attributesFile', GIT_CONFIG_VALUE_0: '/dev/null',
  });
  const { repo, config, base, worktreeConfig, git, commitAll, staged, assertDeferred } = fixture;
  place(config, `${base}${extension}`);
  place(worktreeConfig, excluding);
  assertDeferred('excluding file');
  rmSync(worktreeConfig);
  mkdirSync(worktreeConfig);
  assertDeferred('directory');
  rmSync(worktreeConfig, { recursive: true });
  assert.equal(git('add', '--', tracked), '');
  place(worktreeConfig, '[user]\n\tname = test\n');
  assert.equal(git('add', 'a'), '');
  assert.deepEqual(await staged(), [ignored, tracked]);

  place(config, base);
  place(worktreeConfig, excluding);
  assert.equal(git('add', '-A'), '');
  assert.deepEqual(await staged(), [ignored, tracked, visible]);
  place(join(repo, 'later.txt'), 'one\n');
  assert.match(commitAll() ?? '', /^[0-9a-f]{40}$/);
});
