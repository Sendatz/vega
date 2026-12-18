import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { resolveCacheRoot } from '../core/cache.js';
import { tryExecGitSyncInProcess } from '../core/git.js';
import { changedPathsWithPreviousNames } from './feature-paths.js';

function git(root: string, ...args: readonly string[]): string {
  const full = ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args];
  const fast = tryExecGitSyncInProcess(root, full);
  if (fast !== undefined) return fast;
  return execFileSync('git', full, { cwd: root, encoding: 'utf8' });
}

function repository(t: TestContext): string {
  const cache = resolveCacheRoot();
  mkdirSync(cache, { recursive: true });
  const root = mkdtempSync(join(cache, 'svega-feature-paths-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '--quiet');
  return root;
}

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function commit(root: string): string {
  git(root, 'add', '--all');
  git(root, 'commit', '--quiet', '--allow-empty', '--message', 'fixture');
  return git(root, 'rev-parse', 'HEAD').trim();
}

test('an exact rename across scopes lists both the previous and the new path', async (t) => {
  const root = repository(t);
  write(root, 'frontend/view.ts', 'export const view = 1;\n');
  const base = commit(root);
  mkdirSync(join(root, 'backend'));
  git(root, 'mv', 'frontend/view.ts', 'backend/view.ts');
  const head = commit(root);
  assert.match(git(root, 'diff', '--name-status', '-M', base, head), /^R100\t/);

  assert.deepEqual(await changedPathsWithPreviousNames(root, base, head), ['backend/view.ts', 'frontend/view.ts']);
});

test('added, deleted and modified paths are listed and unchanged paths are not', async (t) => {
  const root = repository(t);
  write(root, 'deleted.txt', 'removed content\n');
  write(root, 'modified.txt', 'before\n');
  write(root, 'unchanged.txt', 'same\n');
  const base = commit(root);
  rmSync(join(root, 'deleted.txt'));
  write(root, 'modified.txt', 'after\n');
  write(root, 'added.txt', 'a different file altogether\n');
  const head = commit(root);

  assert.deepEqual(await changedPathsWithPreviousNames(root, base, head), ['added.txt', 'deleted.txt', 'modified.txt']);
});

test('commits without changes list nothing', async (t) => {
  const root = repository(t);
  write(root, 'kept.txt', 'kept\n');
  const base = commit(root);
  const head = commit(root);

  assert.deepEqual(await changedPathsWithPreviousNames(root, base, base), []);
  assert.deepEqual(await changedPathsWithPreviousNames(root, base, head), []);
});

test('names with spaces, tabs, newlines and non-ASCII characters are exact, sorted and unique', async (t) => {
  const root = repository(t);
  write(root, 'old name.txt', 'moved content\n');
  const base = commit(root);
  git(root, 'mv', 'old name.txt', 'new\tname.txt');
  write(root, 'line\nbreak.txt', 'newline\n');
  write(root, 'with space/a b.txt', 'space\n');
  write(root, '日本語/café.txt', 'non-ascii\n');
  write(root, 'Zed.txt', 'uppercase\n');
  const head = commit(root);

  assert.deepEqual(await changedPathsWithPreviousNames(root, base, head), [
    'Zed.txt', 'line\nbreak.txt', 'new\tname.txt', 'old name.txt', 'with space/a b.txt', '日本語/café.txt',
  ]);
});

test('a commit that the repository does not hold fails', async (t) => {
  const root = repository(t);
  write(root, 'kept.txt', 'kept\n');
  const head = commit(root);
  const stale = '0123456789012345678901234567890123456789';

  await assert.rejects(changedPathsWithPreviousNames(root, stale, head));
  await assert.rejects(changedPathsWithPreviousNames(root, head, stale));
});

test('local edits stay out of the result and the worktree and index stay as they were', async (t) => {
  const root = repository(t);
  write(root, 'committed.txt', 'before\n');
  write(root, 'dirty.txt', 'clean\n');
  const base = commit(root);
  write(root, 'committed.txt', 'after\n');
  const head = commit(root);
  write(root, 'dirty.txt', 'local edit\n');
  write(root, 'staged.txt', 'staged only\n');
  git(root, 'add', 'staged.txt');
  write(root, 'untracked.txt', 'untracked\n');
  const status = git(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all');
  const index = readFileSync(join(root, '.git', 'index'));

  assert.deepEqual(await changedPathsWithPreviousNames(root, base, head), ['committed.txt']);

  assert.deepEqual(readFileSync(join(root, '.git', 'index')), index);
  assert.equal(git(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'), status);
  assert.equal(git(root, 'rev-parse', 'HEAD').trim(), head);
  assert.equal(readFileSync(join(root, 'dirty.txt'), 'utf8'), 'local edit\n');
  assert.equal(readFileSync(join(root, 'untracked.txt'), 'utf8'), 'untracked\n');
});
