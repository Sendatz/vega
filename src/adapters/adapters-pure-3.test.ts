import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { execFixtureGit } from '../core/git-setup.test.fixture.js';
import { execGit } from '../core/git.js';
import { withAmbientEnv } from '../core/signing-env.js';
import { fixture } from './adapters.test.fixture.js';
import { createIsolatedWorktree, removeIsolatedWorktree } from './orchestrators.js';

test('creates Git worktrees under the cache and preserves dirty job files', async (t) => withAmbientEnv({
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
}, async () => {
  const root = await fixture(t);
  const repoRoot = join(root, 'repo');
  const cacheRoot = join(root, 'cache');
  await mkdir(repoRoot);
  execFixtureGit(repoRoot, ['init', '-b', 'main']);
  await writeFile(join(repoRoot, 'example.txt'), 'base');
  await execGit(repoRoot, ['add', '.']);
  await execGit(repoRoot, ['-c', 'user.name=Svega', '-c', 'user.email=svega@example.test', 'commit', '-m', 'Base']);
  execFixtureGit(repoRoot, ['tag', 'baseline']);
  await writeFile(join(repoRoot, 'example.txt'), 'dirty source');

  await assert.rejects(createIsolatedWorktree({ repoRoot, cacheRoot, jobId: '../escape' }), /job ID/i);
  await assert.rejects(createIsolatedWorktree({ repoRoot, cacheRoot: join(repoRoot, 'cache'), jobId: 'nested' }), /outside/i);
  await assert.rejects(readFile(join(repoRoot, 'cache')), { code: 'ENOENT' });

  const job = { repoRoot, cacheRoot, jobId: 'audit-42', baseRef: 'baseline' };
  const handle = await createIsolatedWorktree(job);
  t.after(() => removeIsolatedWorktree(handle, { deleteBranch: true }).catch(() => {}));
  assert.equal(handle.worktreeRoot, join(await realpath(cacheRoot), 'worktrees', 'audit-42'));
  assert.equal(await readFile(join(handle.worktreeRoot, 'example.txt'), 'utf8'), 'base');
  assert.equal(await readFile(join(repoRoot, 'example.txt'), 'utf8'), 'dirty source');
  assert.match(await execGit(handle.worktreeRoot, ['branch', '--show-current']), /svega\/audit-42/);
  await assert.rejects(createIsolatedWorktree(job));

  await writeFile(join(handle.worktreeRoot, 'example.txt'), 'job edit');
  await assert.rejects(removeIsolatedWorktree(handle, { deleteBranch: true }), /modified|dirty/i);
  assert.equal(await readFile(join(handle.worktreeRoot, 'example.txt'), 'utf8'), 'job edit');
  execFixtureGit(handle.worktreeRoot, ['restore', 'example.txt']);
  const otherHead = '0'.repeat(40);
  await assert.rejects(removeIsolatedWorktree(handle, { deleteBranch: true, expectedHeadSha: otherHead }), new RegExp(`is no longer at ${otherHead}$`));
  assert.equal(await readFile(join(handle.worktreeRoot, 'example.txt'), 'utf8'), 'base');
  await removeIsolatedWorktree(handle, { deleteBranch: true, expectedHeadSha: handle.baseSha });
  await removeIsolatedWorktree(handle, { deleteBranch: true });
  assert.doesNotMatch(await execGit(repoRoot, ['worktree', 'list']), /audit-42/);
  assert.doesNotMatch(await execGit(repoRoot, ['branch', '--list']), /audit-42/);
  assert.equal(await execGit(repoRoot, ['status', '--porcelain']), ' M example.txt\n');
}));
