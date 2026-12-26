import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  clearSyncTurnGitCache, computeChangedScope, tryCommitAllLooseSync, tryExecGitSyncInProcess, tryListWorktreeFilesFast,
} from './git.js';
import { withAmbientEnv } from './signing-env.js';

const enabled: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1',
};
const disabled: NodeJS.ProcessEnv = { ...enabled, GIT_CONFIG_GLOBAL: '/dev/null' };
const tracked = 'tmp/tracked.txt';
const ignored = 'tmp/ignored.txt';
const visible = 'visible.txt';

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function makeFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-user-ignore-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const xdg = join(root, 'xdg');
  const clean = join(root, 'clean');
  const configured = join(root, 'configured');
  for (const dir of [repo, clean]) mkdirSync(dir);
  write(home, '.config/git/ignore', '**/ignored.txt\n');
  write(xdg, 'git/ignore', '**/ignored.txt\n');
  write(configured, '.config/git/config', '[core]\n\texcludesFile = rules\n');
  assert.notEqual(git(repo, disabled, 'init', '-q', '-b', 'main'), undefined);
  write(repo, tracked, 'one\n');
  assert.equal(git(repo, disabled, 'add', '--', tracked), '');
  assert.equal(git(repo, disabled, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base'), '');
  write(repo, tracked, 'one\ntwo\n');
  write(repo, ignored, 'one\n');
  write(repo, visible, 'one\n');
  return { repo, home, xdg, clean, configured };
}

function git(repo: string, env: NodeJS.ProcessEnv, ...args: string[]): string | undefined {
  return tryExecGitSyncInProcess(repo, args, env);
}

function list(repo: string, env: NodeJS.ProcessEnv, mode: 'untracked' | 'cached-and-others') {
  return withAmbientEnv(env, () => tryListWorktreeFilesFast(repo, mode));
}

function snapshot(repo: string) {
  return {
    index: readFileSync(join(repo, '.git', 'index')),
    objects: readdirSync(join(repo, '.git', 'objects'), { recursive: true }).sort(),
  };
}

async function assertDeferred(repo: string, env: NodeJS.ProcessEnv, label: string): Promise<void> {
  const before = snapshot(repo);
  assert.equal(await list(repo, env, 'untracked'), undefined, label);
  assert.equal(await list(repo, env, 'cached-and-others'), undefined, label);
  assert.equal(git(repo, env, 'add', '-A'), undefined, label);
  assert.equal(git(repo, env, 'add', '--', ignored), undefined, label);
  assert.deepEqual(snapshot(repo), before, label);
}

test('user ignore files leave listing and staging to native Git without writes', async (t) => {
  const { repo, home, xdg, clean, configured } = makeFixture(t);
  const cases: ReadonlyArray<readonly [string, NodeJS.ProcessEnv]> = [
    ['XDG without HOME', { ...disabled, XDG_CONFIG_HOME: xdg }],
    ['XDG with empty HOME', { ...disabled, HOME: '', XDG_CONFIG_HOME: xdg }],
    ['XDG over a clean HOME', { ...disabled, HOME: clean, XDG_CONFIG_HOME: xdg }],
    ['HOME without XDG', { ...disabled, HOME: home }],
    ['HOME with empty XDG', { ...disabled, HOME: home, XDG_CONFIG_HOME: '' }],
    ['HOME with empty XDG and global config', { ...enabled, HOME: home, XDG_CONFIG_HOME: '' }],
    ['HOME config with empty XDG', { ...enabled, HOME: configured, XDG_CONFIG_HOME: '' }],
  ];
  for (const [label, env] of cases) await assertDeferred(repo, env, label);

  for (const rule of ['other.txt', `!/${ignored}`]) {
    write(repo, '.gitignore', `${rule}\n`);
    await assertDeferred(repo, { ...disabled, HOME: home }, `.gitignore ${rule}`);
  }
  rmSync(join(repo, '.gitignore'));
  write(repo, '.git/info/exclude', 'other.txt\n');
  clearSyncTurnGitCache();
  await assertDeferred(repo, { ...disabled, HOME: home }, 'info/exclude');
});

test('homes without an applicable ignore file keep listing and staging in process', async (t) => {
  const { repo, home, clean } = makeFixture(t);
  const cases: ReadonlyArray<readonly [string, NodeJS.ProcessEnv]> = [
    ['no home', disabled],
    ['empty XDG without HOME', { ...disabled, XDG_CONFIG_HOME: '' }],
    ['clean HOME', { ...disabled, HOME: clean }],
    ['clean HOME with global config', { ...enabled, HOME: clean, XDG_CONFIG_HOME: '' }],
    ['clean XDG over HOME', { ...disabled, HOME: home, XDG_CONFIG_HOME: clean }],
  ];
  for (const [label, env] of cases) {
    assert.deepEqual(await list(repo, env, 'untracked'), [ignored, visible], label);
    assert.deepEqual(await list(repo, env, 'cached-and-others'), [ignored, tracked, visible], label);
  }

  const env = { ...disabled, HOME: clean };
  write(clean, '.config/git/ignore', '**/ignored.txt\n');
  await assertDeferred(repo, env, 'ignore file added after an earlier lookup');
  rmSync(join(clean, '.config', 'git', 'ignore'));
  assert.equal(git(repo, env, 'add', '-A'), '');
  assert.deepEqual(await list(repo, env, 'untracked'), []);
});

test('a repository exclude alone still filters changed scope in process', async (t) => {
  const { repo, home, clean } = makeFixture(t);
  write(repo, '.git/info/exclude', 'ignored.txt\n');
  clearSyncTurnGitCache();
  for (const env of [{ ...disabled, HOME: clean }, { ...disabled, HOME: home, XDG_CONFIG_HOME: clean }]) {
    const scope = await withAmbientEnv(env, () => computeChangedScope(repo));
    assert.deepEqual(scope.changedFiles, [tracked, visible]);
    assert.deepEqual([...scope.changedLines], [
      [tracked, [{ start: 2, end: 2 }]],
      [visible, [{ start: 1, end: 1 }]],
    ]);
  }
});

test('user ignore files leave status and whole-tree commits to native Git without writes', (t) => {
  const { repo, home, xdg, clean, configured } = makeFixture(t);
  write(configured, '.gitconfig', '[core]\n\texcludesFile = ~/rules\n');
  const statusV1 = ['status', '--porcelain', '--untracked-files=all'];
  const statusV1Nul = ['status', '--porcelain', '-z', '--untracked-files=all'];
  const statusV2 = ['status', '--porcelain=v2', '-z', '--branch', '--no-renames', '--untracked-files=all'];
  const absent = { ...disabled, HOME: clean };
  const present = { ...disabled, HOME: home };
  const commit = (env: NodeJS.ProcessEnv, onlyTracked: boolean) =>
    withAmbientEnv(env, () => tryCommitAllLooseSync(repo, { message: 'change', onlyTracked }));

  assert.equal(git(repo, absent, ...statusV1), ` M ${tracked}\n?? ${ignored}\n?? ${visible}\n`);
  assert.equal(git(repo, absent, ...statusV1Nul), ` M ${tracked}\0?? ${ignored}\0?? ${visible}\0`);
  const v2Records = git(repo, absent, ...statusV2)?.split('\0').filter((record) => record.startsWith('? '));
  assert.deepEqual(v2Records, [`? ${ignored}`, `? ${visible}`]);

  const before = snapshot(repo);
  const cases: ReadonlyArray<readonly [string, NodeJS.ProcessEnv]> = [
    ['HOME ignore file', present],
    ['XDG ignore file', { ...disabled, XDG_CONFIG_HOME: xdg }],
    ['excludesFile in HOME/.gitconfig', { ...enabled, HOME: configured, XDG_CONFIG_HOME: clean }],
  ];
  for (const [label, env] of cases) {
    for (const args of [statusV1, statusV1Nul, statusV2]) assert.equal(git(repo, env, ...args), undefined, label);
    assert.equal(commit(env, false), undefined, label);
  }
  assert.deepEqual(snapshot(repo), before);

  for (const path of [ignored, visible]) rmSync(join(repo, path));
  assert.equal(git(repo, present, ...statusV1), ` M ${tracked}\n`);
  assert.match(commit(present, true) ?? '', /^[0-9a-f]{40}$/);
  for (const path of [ignored, visible]) write(repo, path, 'one\n');
  assert.match(commit(absent, false) ?? '', /^[0-9a-f]{40}$/);
  assert.equal(git(repo, present, ...statusV1), '');
});

test('relative settings and one-line sections leave listing and commits to native Git without writes', async (t) => {
  const { repo, clean, configured } = makeFixture(t);
  const relativeHome = '.git/user';
  const relativeConfig = `${relativeHome}/.gitconfig`;
  write(repo, relativeConfig, '[core]\n\texcludesFile = ~/rules\n');
  write(repo, `${relativeHome}/.config/git/ignore`, '**/ignored.txt\n');
  write(repo, `${relativeHome}/git/ignore`, '**/ignored.txt\n');
  const config = (name: string, text: string): NodeJS.ProcessEnv => {
    write(configured, name, text);
    return { ...enabled, HOME: clean, GIT_CONFIG_GLOBAL: join(configured, name) };
  };
  const commit = (env: NodeJS.ProcessEnv) =>
    withAmbientEnv(env, () => tryCommitAllLooseSync(repo, { message: 'change' }));

  const before = snapshot(repo);
  const deferred: ReadonlyArray<readonly [string, NodeJS.ProcessEnv]> = [
    ['relative XDG', { ...disabled, HOME: clean, XDG_CONFIG_HOME: relativeHome }],
    ['relative HOME ignore file', { ...disabled, HOME: relativeHome }],
    ['relative HOME config', { ...enabled, HOME: relativeHome, XDG_CONFIG_HOME: clean }],
    ['relative HOME include', {
      ...config('include', '[include]\n\tpath = ~/.gitconfig\n'), HOME: relativeHome, XDG_CONFIG_HOME: clean,
    }],
    ['relative global config', { ...enabled, HOME: clean, GIT_CONFIG_GLOBAL: relativeConfig }],
    ['relative system config', {
      ...disabled, HOME: clean, GIT_CONFIG_NOSYSTEM: '0', GIT_CONFIG_SYSTEM: relativeConfig,
    }],
    ['one-line core', config('core', '[core] excludesFile = ~/rules\n')],
    ['one-line core after another header', config('headers', '[user] [core]excludesFile=~/rules\n')],
    ['one-line include', config('one-line-include', '[include] path = core\n')],
  ];
  for (const [label, env] of deferred) {
    assert.equal(await list(repo, env, 'untracked'), undefined, label);
    assert.equal(commit(env), undefined, label);
  }
  assert.deepEqual(snapshot(repo), before);

  const inProcess: ReadonlyArray<readonly [string, NodeJS.ProcessEnv]> = [
    ['unused relative HOME', { ...disabled, HOME: relativeHome, XDG_CONFIG_HOME: clean }],
    ['disabled relative system config', { ...disabled, HOME: clean, GIT_CONFIG_SYSTEM: relativeConfig }],
    ['empty config paths', {
      ...enabled, HOME: clean, GIT_CONFIG_NOSYSTEM: '0', GIT_CONFIG_SYSTEM: '', GIT_CONFIG_GLOBAL: '',
    }],
    ['unrelated one-line section', config('user', '[user] name = test\n')],
  ];
  for (const [label, env] of inProcess) {
    assert.deepEqual(await list(repo, env, 'untracked'), [ignored, visible], label);
  }
  assert.match(commit({ ...disabled, HOME: relativeHome, XDG_CONFIG_HOME: clean }) ?? '', /^[0-9a-f]{40}$/);
});
