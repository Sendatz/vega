import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test, { type TestContext } from 'node:test';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';

const identity = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid'];
const tracked = ['keep.txt', 'a/b/keep.txt'];

function makeRepo(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-clean-gitlinks-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  mkdirSync(home);
  mkdirSync(join(repo, 'a', 'b'), { recursive: true });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
  };
  const git = (cwd: string, ...args: string[]): string | undefined => tryExecGitSyncInProcess(cwd, args, env);
  assert.notEqual(git(repo, 'init', '-q', '-b', 'main'), undefined);
  for (const path of tracked) writeFileSync(join(repo, path), `${path}\n`);
  assert.equal(git(repo, 'add', '--', ...tracked), '');
  return { repo, git };
}

function addUntracked(repo: string): void {
  mkdirSync(join(repo, 'empty'));
  mkdirSync(join(repo, 'scratch', 'deep'), { recursive: true });
  for (const path of ['loose.txt', 'a/b/loose.txt', 'scratch/deep/note.txt']) writeFileSync(join(repo, path), 'loose\n');
}

function snapshot(repo: string): string[][] {
  return readdirSync(repo, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return [relative(repo, path), entry.isFile() ? readFileSync(path, 'latin1') : 'directory'];
    })
    .sort();
}

function modeOf(repo: string, path: string): number {
  const raw = readFileSync(join(repo, '.git', 'index'));
  const at = raw.indexOf(`${path}\0`);
  assert.notEqual(at, -1, `${path} is not in the index`);
  return raw.readUInt32BE(at - 38);
}

for (const link of ['module', 'a/b/module']) {
  test(`clean leaves the registered submodule ${link} and its siblings to native Git without writes`, (t) => {
    const { repo, git } = makeRepo(t);
    const lib = join(repo, link);
    mkdirSync(lib);
    writeFileSync(join(lib, 'notes.txt'), 'notes\n');
    assert.notEqual(git(lib, 'init', '-q', '-b', 'main'), undefined);
    assert.equal(git(lib, 'add', '--', 'notes.txt'), '');
    assert.equal(git(lib, ...identity, 'commit', '-qm', 'nested'), '');
    assert.equal(git(repo, 'add', '-f', link), '');
    assert.equal(modeOf(repo, link), 0o160000);
    addUntracked(repo);

    const refuse = (label: string): void => {
      const before = snapshot(repo);
      for (const flags of ['-fd', '-qfd']) {
        assert.equal(git(repo, 'clean', flags), undefined, `${label}: ${flags}`);
        assert.deepEqual(snapshot(repo), before, `${label}: ${flags}`);
      }
    };
    refuse('checked out');
    rmSync(join(lib, '.git'), { recursive: true, force: true });
    refuse('local notes');
    rmSync(join(lib, 'notes.txt'));
    refuse('empty');
  });
}

test('clean still removes ordinary untracked files and directories in process', (t) => {
  const { repo, git } = makeRepo(t);
  const before = snapshot(repo);
  const removed = ['Removing a/b/loose.txt', 'Removing empty/', 'Removing loose.txt', 'Removing scratch/'];
  for (const [flags, expected] of [['-fd', removed], ['-qfd', []]] as const) {
    addUntracked(repo);
    const output = git(repo, 'clean', flags);
    assert.notEqual(output, undefined, flags);
    assert.deepEqual(output?.split('\n').filter((line) => line !== '').sort(), expected, flags);
    assert.deepEqual(snapshot(repo), before, flags);
  }
});
