import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { tryExecGitSyncInProcess, tryListWorktreeFilesFast } from './git.js';
import { withAmbientEnv } from './signing-env.js';

const onWindows = process.platform === 'win32';
const base: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1',
};
const disabled: NodeJS.ProcessEnv = { ...base, GIT_CONFIG_GLOBAL: '/dev/null' };
const nativeNull: NodeJS.ProcessEnv = { ...base, GIT_CONFIG_GLOBAL: onWindows ? 'NUL' : '/dev/null' };
const stagingCommands = [['add', '--all'], ['add', '--', 'value']];

function makeRoot(t: TestContext): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-null-device-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function git(repo: string, env: NodeJS.ProcessEnv, ...args: string[]): string | undefined {
  return tryExecGitSyncInProcess(repo, args, env);
}

function makeRepo(root: string): string {
  const repo = mkdtempSync(join(root, 'repo-'));
  assert.notEqual(git(repo, disabled, 'init', '-q', '-b', 'main'), undefined);
  writeFileSync(join(repo, 'value'), 'one\n');
  return repo;
}

function objects(repo: string) {
  return readdirSync(join(repo, '.git', 'objects'), { recursive: true }).sort();
}

async function assertStaged(root: string, env: NodeJS.ProcessEnv, label: string): Promise<void> {
  for (const command of stagingCommands) {
    const repo = makeRepo(root);
    assert.equal(git(repo, env, ...command), '', label);
    assert.deepEqual(await withAmbientEnv(disabled, () => tryListWorktreeFilesFast(repo, 'untracked')), [], label);
  }
}

function assertDeferred(root: string, env: NodeJS.ProcessEnv, label: string): void {
  for (const command of stagingCommands) {
    const repo = makeRepo(root);
    const before = objects(repo);
    assert.equal(git(repo, env, ...command), undefined, label);
    assert.equal(existsSync(join(repo, '.git', 'index')), false, label);
    assert.deepEqual(objects(repo), before, label);
  }
}

test('the native null device as global config keeps repeated staging and commits in process', (t) => {
  const repo = makeRepo(makeRoot(t));
  const heads = ['two\n', 'three\n'].map((text) => {
    writeFileSync(join(repo, 'value'), text);
    assert.equal(git(repo, nativeNull, 'add', '--all'), '');
    assert.equal(
      git(repo, nativeNull, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'change'),
      '',
    );
    return git(repo, nativeNull, 'rev-parse', 'HEAD')?.trim() ?? '';
  });
  for (const head of heads) assert.match(head, /^[0-9a-f]{40}$/);
  assert.notEqual(heads[0], heads[1]);
});

test('NUL disables global config only on Windows and other relative paths stay with native Git', async (t) => {
  const root = makeRoot(t);
  for (const name of ['NUL', 'nul']) {
    const env = { ...base, GIT_CONFIG_GLOBAL: name };
    if (onWindows) await assertStaged(root, env, name);
    else assertDeferred(root, env, name);
  }
  for (const name of ['settings/NUL', 'relative-config']) {
    assertDeferred(root, { ...base, GIT_CONFIG_GLOBAL: name }, name);
  }
});

test('Windows profile variables without HOME leave null device staging to native Git', async (t) => {
  const root = makeRoot(t);
  const profile = join(root, 'profile');
  const clean = join(root, 'clean');
  mkdirSync(join(profile, '.config', 'git'), { recursive: true });
  writeFileSync(join(profile, '.config', 'git', 'ignore'), 'value\n');
  mkdirSync(clean);
  const homeShare = { HOMEDRIVE: profile.slice(0, 2), HOMEPATH: profile.slice(2) };
  const profiles: readonly NodeJS.ProcessEnv[] = [{ USERPROFILE: profile }, homeShare, { UserProfile: profile }, { Home: profile }];
  for (const settings of profiles) {
    const env = { ...nativeNull, ...settings };
    const label = Object.keys(settings).join('+');
    if (onWindows) assertDeferred(root, env, label);
    else await assertStaged(root, env, label);
  }
  const allSettings = { ...nativeNull, ...homeShare, USERPROFILE: profile };
  await assertStaged(root, { ...allSettings, HOME: clean }, 'explicit HOME over profile variables');
  await assertStaged(root, { ...allSettings, XDG_CONFIG_HOME: clean }, 'absolute XDG over profile variables');
  await assertStaged(root, { ...nativeNull, USERPROFILE: undefined }, 'undefined profile variable');
});

test('mixed-case configuration variables leave Windows null device staging to native Git', async (t) => {
  const root = makeRoot(t);
  const home = join(root, 'home');
  const xdg = join(home, '.config');
  const ignore = join(xdg, 'git', 'ignore');
  const clean = join(root, 'clean');
  mkdirSync(join(xdg, 'git'), { recursive: true });
  writeFileSync(ignore, 'value\n');
  mkdirSync(clean);
  const cleanHome = { ...nativeNull, HOME: clean };
  const cases: readonly (readonly [string, NodeJS.ProcessEnv])[] = [
    ['XDG alias without HOME', { ...nativeNull, Xdg_Config_Home: xdg }],
    ['XDG alias with a clean HOME', { ...cleanHome, Xdg_Config_Home: xdg }],
    ['HOME alias beside a clean HOME', { ...cleanHome, Home: home }],
    ['command configuration aliases', {
      ...cleanHome, Git_Config_Count: '1', Git_Config_Key_0: 'core.excludesFile', Git_Config_Value_0: ignore,
    }],
    ['global configuration alias', { ...base, HOME: clean, Git_Config_Global: 'NUL' }],
  ];
  for (const [label, env] of cases) {
    if (onWindows) assertDeferred(root, env, label);
    else await assertStaged(root, env, label);
  }
  await assertStaged(
    root,
    { ...cleanHome, XDG_CONFIG_HOME: clean, Xdg_Config_Home: undefined, Path: base.PATH },
    'ordinary Path and undefined alias',
  );
});

test('inline core sections in global config leave staging to native Git', (t) => {
  const root = makeRoot(t);
  const repo = makeRepo(root);
  const home = join(root, 'home');
  const ignore = join(root, 'ignored');
  const adjacent = join(root, 'adjacent');
  const plain = join(root, 'plain');
  const setting = `[core] excludesFile = ${JSON.stringify(ignore)}\n`;
  mkdirSync(home);
  writeFileSync(ignore, 'value\n');
  writeFileSync(join(home, '.gitconfig'), setting);
  writeFileSync(adjacent, `[user]${setting}`);
  writeFileSync(plain, '[user] name = Test User\n');
  const before = objects(repo);
  const cases: readonly (readonly [string, NodeJS.ProcessEnv])[] = [
    ['home config', { ...base, HOME: home }],
    ['adjacent section headers', { ...base, HOME: home, GIT_CONFIG_GLOBAL: adjacent }],
  ];
  for (const [label, env] of cases) {
    for (const command of stagingCommands) assert.equal(git(repo, env, ...command), undefined, label);
  }
  assert.equal(existsSync(join(repo, '.git', 'index')), false);
  assert.deepEqual(objects(repo), before);
  assert.equal(git(repo, { ...base, HOME: home, GIT_CONFIG_GLOBAL: plain }, 'add', '--all'), '', 'unrelated inline section');
});

test('ambiguous Windows user locations leave slash null device staging to native Git', (t) => {
  const root = makeRoot(t);
  const repo = makeRepo(root);
  const profile = join(root, 'profile');
  const xdg = join(profile, '.config');
  const clean = join(root, 'clean');
  mkdirSync(join(xdg, 'git'), { recursive: true });
  writeFileSync(join(xdg, 'git', 'ignore'), 'value\n');
  const before = objects(repo);
  const cases: readonly (readonly [string, NodeJS.ProcessEnv])[] = [
    ['XDG alias without HOME', { Xdg_Config_Home: xdg }],
    ['XDG alias with a clean HOME', { HOME: clean, Xdg_Config_Home: xdg }],
    ['HOME alias', { Home: profile }],
    ['USERPROFILE', { USERPROFILE: profile }],
    ['USERPROFILE alias', { UserProfile: profile }],
    ['HOMEDRIVE and HOMEPATH', { HOMEDRIVE: profile.slice(0, 2), HOMEPATH: profile.slice(2) }],
  ];
  for (const [label, settings] of cases) {
    assert.equal(git(repo, { ...disabled, ...settings }, 'add', '--all'), onWindows ? undefined : '', label);
  }
  if (onWindows) {
    assert.equal(existsSync(join(repo, '.git', 'index')), false);
    assert.deepEqual(objects(repo), before);
  }
  assert.equal(git(repo, { ...disabled, HOME: clean, USERPROFILE: profile }, 'add', '--all'), '', 'clean HOME over USERPROFILE');
});

test('the native null device still honors explicit user ignore files', async (t) => {
  const root = makeRoot(t);
  const home = join(root, 'home');
  const xdg = join(root, 'xdg');
  const clean = join(root, 'clean');
  for (const dir of [join(home, '.config', 'git'), join(xdg, 'git')]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'ignore'), 'value\n');
  }
  mkdirSync(clean);
  assertDeferred(root, { ...nativeNull, HOME: home }, 'HOME ignore file');
  assertDeferred(root, { ...nativeNull, XDG_CONFIG_HOME: xdg }, 'XDG ignore file without HOME');
  assertDeferred(root, { ...nativeNull, HOME: clean, XDG_CONFIG_HOME: xdg }, 'XDG ignore file over a clean HOME');
  await assertStaged(root, { ...nativeNull, HOME: clean }, 'clean HOME');
  await assertStaged(root, { ...nativeNull, HOME: home, XDG_CONFIG_HOME: clean }, 'clean XDG over HOME');
});
