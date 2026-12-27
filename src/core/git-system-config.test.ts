import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { tryListWorktreeFilesFast } from './git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';
import { withAmbientEnv } from './signing-env.js';

const tracked = 'tmp/tracked.txt';
const untracked = ['ignored.txt', 'tmp/ignored.txt', 'visible.txt'];
const deferredInit = { result: undefined, head: undefined };

function place(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function git(repo: string, env: NodeJS.ProcessEnv, ...args: string[]): string | undefined {
  return tryExecGitSyncInProcess(repo, args, env);
}

function list(repo: string, env: NodeJS.ProcessEnv) {
  return withAmbientEnv(env, () => tryListWorktreeFilesFast(repo, 'untracked'));
}

function makeFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-system-config-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  for (const dir of [repo, home]) mkdirSync(dir);
  const system = join(root, 'system');
  place(join(root, 'rules'), 'ignored.txt\n');
  place(system, `[init]\n\tdefaultBranch = trunk\n[core]\n\texcludesFile = ${JSON.stringify(join(root, 'rules'))}\n`);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: system,
    GIT_ATTR_NOSYSTEM: '1',
  };
  assert.notEqual(git(repo, env, 'init', '-q', '-b', 'main'), undefined);
  place(join(repo, tracked), 'one\n');
  assert.equal(git(repo, env, 'add', '--', tracked), '');
  assert.equal(git(repo, env, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base'), '');
  place(join(repo, tracked), 'one\ntwo\n');
  for (const path of untracked) place(join(repo, path), 'one\n');
  return { root, repo, env };
}

function init(root: string, env: NodeJS.ProcessEnv) {
  const target = mkdtempSync(join(root, 'init-'));
  const result = git(target, env, 'init', '-q');
  const head = existsSync(join(target, '.git')) ? readFileSync(join(target, '.git', 'HEAD'), 'utf8') : undefined;
  return { result, head };
}

function snapshot(repo: string) {
  return {
    index: readFileSync(join(repo, '.git', 'index')),
    objects: readdirSync(join(repo, '.git', 'objects'), { recursive: true }).map(String).sort(),
    files: [tracked, ...untracked].map((path) => readFileSync(join(repo, path), 'utf8')),
  };
}

async function assertDeferred(repo: string, env: NodeJS.ProcessEnv, label: string): Promise<void> {
  assert.equal(await list(repo, env), undefined, label);
  for (const args of [['add', '-A'], ['clean', '-fd'], ['clean', '-qfd']]) {
    assert.equal(git(repo, env, ...args), undefined, `${label}: ${args.join(' ')}`);
  }
}

test('false spellings keep the system default branch and ignore rules active', async (t) => {
  const { root, repo, env } = makeFixture(t);
  const before = snapshot(repo);
  for (const flag of [undefined, '', '0', 'no', 'OFF', 'False']) {
    const active = { ...env, GIT_CONFIG_NOSYSTEM: flag };
    assert.deepEqual(init(root, active), { result: '', head: 'ref: refs/heads/trunk\n' }, flag);
    await assertDeferred(repo, active, `flag ${flag}`);
  }
  assert.deepEqual(snapshot(repo), before);

  const plain = join(root, 'plain');
  place(plain, '[init]\n\tdefaultBranch = plain\n');
  const harmless = { ...env, GIT_CONFIG_NOSYSTEM: 'no', GIT_CONFIG_SYSTEM: plain };
  assert.deepEqual(init(root, harmless), { result: '', head: 'ref: refs/heads/plain\n' });
  assert.deepEqual(await list(repo, harmless), untracked);
});

test('true spellings ignore the system file and keep work in process', async (t) => {
  const { root, repo, env } = makeFixture(t);
  for (const flag of ['1', 'true', 'YeS', 'ON']) {
    const isolated = { ...env, GIT_CONFIG_NOSYSTEM: flag };
    assert.deepEqual(init(root, isolated), { result: '', head: 'ref: refs/heads/master\n' }, flag);
    assert.deepEqual(await list(repo, isolated), untracked, flag);
  }
  const unusedPath = { ...env, GIT_CONFIG_SYSTEM: `${root}/repo/../system` };
  assert.equal(git(repo, unusedPath, 'clean', '-qfd'), '');
  for (const path of untracked) assert.equal(existsSync(join(repo, path)), false, path);
  assert.equal(readFileSync(join(repo, tracked), 'utf8'), 'one\ntwo\n');
});

test('unfamiliar flags and ambiguous system paths go to native Git before any write', async (t) => {
  const { root, repo, env } = makeFixture(t);
  place(join(root, 'outer', 'system'), '[init]\n\tdefaultBranch = other\n');
  mkdirSync(join(root, 'outer', 'inner'));
  symlinkSync(join(root, 'outer', 'inner'), join(root, 'link'), 'junction');
  const before = snapshot(repo);
  const cases: ReadonlyArray<readonly [string, NodeJS.ProcessEnv]> = [
    ...['00', '0x0', '+0', '-0', '0k', '2', '-1', '01', 'unknown'].map((flag) => (
      [`flag ${flag}`, { ...env, GIT_CONFIG_NOSYSTEM: flag }] as const
    )),
    ['parent of a directory link', { ...env, GIT_CONFIG_NOSYSTEM: '0', GIT_CONFIG_SYSTEM: `${root}/link/../system` }],
    ['relative path', { ...env, GIT_CONFIG_NOSYSTEM: 'no', GIT_CONFIG_SYSTEM: 'system' }],
  ];
  for (const [label, uncertain] of cases) {
    assert.deepEqual(init(root, uncertain), deferredInit, label);
    await assertDeferred(repo, uncertain, label);
  }
  assert.deepEqual(snapshot(repo), before);
});
