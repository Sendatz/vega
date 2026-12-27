import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { tryCommitAllLooseSync, tryListWorktreeFilesFast } from './git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';
import { withAmbientEnv } from './signing-env.js';

const base: NodeJS.ProcessEnv = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1' };
const isolated: NodeJS.ProcessEnv = { ...base, GIT_CONFIG_GLOBAL: '/dev/null' };
const attributesOff: NodeJS.ProcessEnv = {
  GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.attributesFile', GIT_CONFIG_VALUE_0: '/dev/null',
};
const tracked = 'tmp/tracked.txt';
const ignored = 'tmp/ignored.txt';
const visible = 'visible.txt';
const include = '[include]\n\tpath = rules.inc # shared\n';
const conditional = '[includeIf "gitdir:**"]\n\tpath = rules.inc # shared\n';
const excluding = '[core]\n\texcludesFile = rules\n';
const status = ['status', '--porcelain', '--untracked-files=all'];

function place(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.next`, text);
  utimesSync(`${path}.next`, 1_700_000_000, 1_700_000_000);
  renameSync(`${path}.next`, path);
}

function git(repo: string, env: NodeJS.ProcessEnv, ...args: string[]): string | undefined {
  return tryExecGitSyncInProcess(repo, args, env);
}

function list(repo: string, env: NodeJS.ProcessEnv, mode: 'untracked' | 'cached-and-others' = 'untracked') {
  return withAmbientEnv(env, () => tryListWorktreeFilesFast(repo, mode));
}

function makeFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-include-ignore-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'tmp'), { recursive: true });
  assert.notEqual(git(repo, isolated, 'init', '-q', '-b', 'main'), undefined);
  writeFileSync(join(repo, tracked), 'one\n');
  assert.equal(git(repo, isolated, 'add', '--', tracked), '');
  assert.equal(git(repo, isolated, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base'), '');
  for (const path of [ignored, visible]) writeFileSync(join(repo, path), 'one\n');

  const HOME = join(root, 'clean');
  const shared = join(root, 'shared', 'global');
  const system = join(root, 'shared', 'system');
  const parents: ReadonlyArray<readonly [string, string, NodeJS.ProcessEnv]> = [
    ['global file', shared, { ...base, HOME, GIT_CONFIG_GLOBAL: shared }],
    ['home file', join(root, 'home', '.gitconfig'), { ...base, HOME: join(root, 'home') }],
    ['XDG file', join(root, 'xdg', 'git', 'config'), { ...base, HOME, XDG_CONFIG_HOME: join(root, 'xdg') }],
    ['system file', system, { ...isolated, HOME, GIT_CONFIG_NOSYSTEM: '0', GIT_CONFIG_SYSTEM: system }],
  ];
  return { repo, shared, sharedEnv: { ...base, HOME, GIT_CONFIG_GLOBAL: shared }, parents };
}

function snapshot(repo: string) {
  return {
    index: readFileSync(join(repo, '.git', 'index')),
    head: readFileSync(join(repo, '.git', 'refs', 'heads', 'main'), 'utf8'),
    objects: readdirSync(join(repo, '.git', 'objects'), { recursive: true }).map(String).sort(),
    files: [ignored, visible].map((path) => readFileSync(join(repo, path), 'utf8')),
  };
}

async function assertCleanAndListDeferred(repo: string, env: NodeJS.ProcessEnv, label: string): Promise<void> {
  assert.equal(await list(repo, env), undefined, label);
  for (const flags of ['-fd', '-qfd']) assert.equal(git(repo, env, 'clean', flags), undefined, `${label}: ${flags}`);
  for (const path of [ignored, visible]) assert.equal(existsSync(join(repo, path)), true, `${label}: ${path}`);
}

test('an include in any shared config leaves every ignore decision to native Git without writes', async (t) => {
  const { repo, parents } = makeFixture(t);
  const before = snapshot(repo);
  for (const [index, [label, parent, env]] of parents.entries()) {
    place(parent, index % 2 === 0 ? include : conditional);
    place(join(dirname(parent), 'rules.inc'), excluding);
    await assertCleanAndListDeferred(repo, env, label);
    assert.equal(await list(repo, env, 'cached-and-others'), undefined, label);
    assert.equal(git(repo, env, ...status), undefined, label);
    const staging = { ...env, ...attributesOff };
    assert.equal(git(repo, staging, 'add', '-A'), undefined, label);
    assert.equal(git(repo, staging, 'add', '--', ignored), undefined, label);
    assert.equal(withAmbientEnv(staging, () => tryCommitAllLooseSync(repo, { message: 'change' })), undefined, label);
  }
  assert.deepEqual(snapshot(repo), before);
});

test('an unchanged parent defers while its included file appears and changes', async (t) => {
  const { repo, shared, sharedEnv } = makeFixture(t);
  const child = join(dirname(shared), 'rules.inc');
  const before = snapshot(repo);
  for (const header of ['[include]', '[includeIf "gitdir:**"]', '[user][include]']) {
    place(shared, `${header}\n\tpath = rules.inc\n`);
    rmSync(child, { force: true });
    await assertCleanAndListDeferred(repo, sharedEnv, `${header} missing`);
    place(child, '[user]\n\tname = test\n');
    await assertCleanAndListDeferred(repo, sharedEnv, `${header} plain`);
    place(child, excluding);
    await assertCleanAndListDeferred(repo, sharedEnv, `${header} excluding`);
  }
  assert.deepEqual(snapshot(repo), before);
});

test('an include that replaces a clean parent of equal time and length defers at once', async (t) => {
  const { repo, parents } = makeFixture(t);
  const plain = `#${'x'.repeat(include.length - 2)}\n`;
  assert.equal(plain.length, include.length);
  for (const [label, parent, env] of parents) {
    place(parent, plain);
    assert.deepEqual(await list(repo, env), [ignored, visible], label);
    place(parent, include);
    await assertCleanAndListDeferred(repo, env, label);
    place(parent, plain);
    assert.deepEqual(await list(repo, env), [ignored, visible], label);
  }
});

test('shared config without an active include keeps listing, status and clean in process', async (t) => {
  const { repo, shared, sharedEnv } = makeFixture(t);
  for (const text of ['[user]\n\tname = test\n', '# [include]\n;\tpath = rules.inc\n[user] name = test\n']) {
    for (const path of [ignored, visible]) writeFileSync(join(repo, path), 'one\n');
    place(shared, text);
    assert.deepEqual(await list(repo, sharedEnv), [ignored, visible], text);
    assert.equal(git(repo, sharedEnv, ...status), `?? ${ignored}\n?? ${visible}\n`, text);
    assert.equal(git(repo, sharedEnv, 'clean', '-qfd'), '', text);
    for (const path of [ignored, visible]) assert.equal(existsSync(join(repo, path)), false, text);
    assert.equal(readFileSync(join(repo, tracked), 'utf8'), 'one\n', text);
  }
});
