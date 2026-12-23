import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { resolveCacheRoot } from '../core/cache.js';
import { tryCommitAllLooseSync, tryDiffLooseRawEntries, tryExecGitSyncInProcess } from '../core/git.js';
import { withAmbientEnv } from '../core/signing-env.js';
import { changedPathsWithPreviousNames } from './feature-paths.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

function git(root: string, ...args: readonly string[]): string {
  const full = ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args];
  const fast = tryExecGitSyncInProcess(root, full, isolatedGitEnv);
  assert.notEqual(fast, undefined, `expected in-process git for ${args.join(' ')}`);
  return fast ?? '';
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

function moveFile(root: string, fromRel: string, toRel: string): void {
  mkdirSync(dirname(join(root, toRel)), { recursive: true });
  renameSync(join(root, fromRel), join(root, toRel));
}

function commit(root: string): string {
  const sha = withAmbientEnv(isolatedGitEnv, () =>
    tryCommitAllLooseSync(root, {
      message: 'fixture',
      allowEmpty: true,
      authorName: 'fixture',
      authorEmail: 'fixture@example.invalid',
    }));
  assert.ok(sha !== undefined);
  return sha;
}

const changedPaths = (root: string, base: string, head: string) =>
  withAmbientEnv(isolatedGitEnv, () => changedPathsWithPreviousNames(root, base, head));

function snapshotWorktree(root: string): readonly string[] {
  const out: string[] = [];
  for (const rel of readdirSync(root, { recursive: true }).map(String).sort()) {
    if (rel === '.git' || rel.startsWith('.git/') || rel.startsWith('.git\\')) continue;
    const full = join(root, rel);
    const st = statSync(full);
    out.push(st.isFile() ? `${rel}:${readFileSync(full, 'utf8')}` : `${rel}/`);
  }
  return out;
}

test('an exact rename across scopes lists both the previous and the new path', async (t) => {
  const root = repository(t);
  write(root, 'frontend/view.ts', 'export const view = 1;\n');
  const base = commit(root);
  moveFile(root, 'frontend/view.ts', 'backend/view.ts');
  const head = commit(root);
  const rawEntries = await withAmbientEnv(isolatedGitEnv, () => tryDiffLooseRawEntries(root, base, head));
  assert.deepEqual(rawEntries?.map((e) => `${e.status}:${e.path}`).sort(), ['A:backend/view.ts', 'D:frontend/view.ts']);

  assert.deepEqual(await changedPaths(root, base, head), ['backend/view.ts', 'frontend/view.ts']);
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

  assert.deepEqual(await changedPaths(root, base, head), ['added.txt', 'deleted.txt', 'modified.txt']);
});

test('commits without changes list nothing', async (t) => {
  const root = repository(t);
  write(root, 'kept.txt', 'kept\n');
  const base = commit(root);
  const head = commit(root);

  assert.deepEqual(await changedPaths(root, base, base), []);
  assert.deepEqual(await changedPaths(root, base, head), []);
});

test('names with spaces, tabs, newlines and non-ASCII characters are exact, sorted and unique', { skip: process.platform === 'win32' }, async (t) => {
  const root = repository(t);
  write(root, 'old name.txt', 'moved content\n');
  const base = commit(root);
  moveFile(root, 'old name.txt', 'new\tname.txt');
  write(root, 'line\nbreak.txt', 'newline\n');
  write(root, 'with space/a b.txt', 'space\n');
  write(root, '日本語/café.txt', 'non-ascii\n');
  write(root, 'Zed.txt', 'uppercase\n');
  const head = commit(root);

  assert.deepEqual(await changedPaths(root, base, head), [
    'Zed.txt', 'line\nbreak.txt', 'new\tname.txt', 'old name.txt', 'with space/a b.txt', '日本語/café.txt',
  ]);
});

test('a commit that the repository does not hold fails', async (t) => {
  const root = repository(t);
  write(root, 'kept.txt', 'kept\n');
  const head = commit(root);
  const stale = '0123456789012345678901234567890123456789';

  await assert.rejects(changedPaths(root, stale, head));
  await assert.rejects(changedPaths(root, head, stale));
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
  const status = snapshotWorktree(root);
  assert.equal(existsSync(join(root, '.git', 'index')), true);
  const index = readFileSync(join(root, '.git', 'index'));

  assert.deepEqual(await changedPaths(root, base, head), ['committed.txt']);

  assert.deepEqual(readFileSync(join(root, '.git', 'index')), index);
  assert.deepEqual(snapshotWorktree(root), status);
  assert.equal(git(root, 'rev-parse', 'HEAD').trim(), head);
  assert.equal(readFileSync(join(root, 'dirty.txt'), 'utf8'), 'local edit\n');
  assert.equal(readFileSync(join(root, 'untracked.txt'), 'utf8'), 'untracked\n');
});
