import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { tryCommitAllLooseSync } from './git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';
import { withAmbientEnv } from './signing-env.js';

const obsolete = 'old/child/a/b/obsolete';
const permissionsApply = process.platform !== 'win32' && process.getuid?.() !== 0;
const divergedCommands = [
  ['switch', '-q', 'main'],
  ['merge', '--no-edit', 'main'],
  ['cherry-pick', 'main'],
  ['reset', '--hard', 'main'],
  ['rebase', 'main'],
] as const;

function makeFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-directory-permissions-')));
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
  };
  const git = (...args: readonly string[]) => tryExecGitSyncInProcess(
    repo,
    ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args],
    env,
  );
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  const read = (path: string): string => readFileSync(join(repo, path), 'utf8');
  const commit = (message: string): string => {
    const sha = withAmbientEnv(env, () => tryCommitAllLooseSync(repo, { message }));
    assert.ok(sha !== undefined);
    return sha;
  };
  const resetTo = (sha: string): void => {
    rmSync(join(repo, 'old', 'child'), { recursive: true, force: true });
    assert.equal(git('reset', '-q', '--hard', sha), '');
    assert.equal(read(obsolete), 'obsolete\n');
  };
  const withMode = (path: string, mode: number, check: () => void): void => {
    const full = join(repo, path);
    const original = lstatSync(full).mode & 0o777;
    chmodSync(full, mode);
    try {
      check();
    } finally {
      if (existsSync(full)) chmodSync(full, original);
    }
  };
  const state = () => ({
    paths: readdirSync(repo, { recursive: true }).map(String).sort(),
    edited: read('edited.txt'),
    git: ['index', 'HEAD', 'refs/heads/main', 'refs/heads/topic'].map((name) => readFileSync(join(repo, '.git', name), 'base64')),
  });
  const assertUntouched = (directory: string, commands: readonly (readonly string[])[]): void => {
    if (!permissionsApply) return;
    const before = state();
    withMode(directory, 0o555, () => {
      for (const command of commands) {
        const label = `${command.join(' ')} with ${directory} read-only`;
        assert.equal(git(...command), undefined, label);
        assert.deepEqual(state(), before, label);
      }
    });
  };
  const assertReplaced = (label: string): void => {
    assert.equal(read('old/child'), 'replacement\n', label);
    assert.equal(read('old/keep.txt'), 'keep\n', label);
    assert.equal(read('edited.txt'), 'after\n', label);
    assert.equal(read('new/added.txt'), 'added\n', label);
    const index = readFileSync(join(repo, '.git', 'index'), 'latin1');
    assert.ok(index.includes('old/child\0'), label);
    assert.equal(index.includes('old/child/'), false, label);
  };
  return { repo, git, write, read, commit, resetTo, withMode, assertUntouched, assertReplaced };
}

test('directory replacements finish when permitted and otherwise reach native Git unchanged', (t) => {
  const { repo, git, write, read, commit, resetTo, withMode, assertUntouched, assertReplaced } = makeFixture(t);
  assert.equal(git('init', '-q', '-b', 'main', '--object-format=sha1'), '');
  write('edited.txt', 'before\n');
  write('old/keep.txt', 'keep\n');
  write(obsolete, 'obsolete\n');
  const base = commit('base');
  rmSync(join(repo, 'old', 'child'), { recursive: true });
  write('old/child', 'replacement\n');
  write('edited.txt', 'after\n');
  write('new/added.txt', 'added\n');
  const main = commit('main');
  assert.equal(git('checkout', '-q', '-b', 'topic'), '');
  resetTo(base);
  assertUntouched('old', [['merge', '--ff-only', 'main']]);

  write('local.md', 'local\n');
  const topic = commit('topic');
  assertUntouched('old', divergedCommands);
  for (const directory of ['old/child', 'old/child/a']) assertUntouched(directory, [['reset', '--hard', 'main']]);

  withMode('old', 0o333, () => assert.notEqual(git('reset', '--hard', 'main'), undefined));
  assertReplaced('reset');
  assert.equal(read('.git/refs/heads/topic'), `${main}\n`);

  resetTo(topic);
  assert.notEqual(git('merge', '--no-edit', 'main'), undefined);
  assertReplaced('merge');
  assert.equal(read('local.md'), 'local\n');
  assert.ok(![base, main, topic].includes(read('.git/refs/heads/topic').trim()));

  resetTo(topic);
  assert.equal(git('switch', '-q', 'main'), '');
  assertReplaced('switch');
  assert.equal(existsSync(join(repo, 'local.md')), false);
  assert.equal(read('.git/HEAD'), 'ref: refs/heads/main\n');
});
