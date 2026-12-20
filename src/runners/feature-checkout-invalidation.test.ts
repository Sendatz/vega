import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { execGit, tryCommitAllLooseSync, tryExecGitSyncInProcess } from '../core/git.js';
import { withAmbientEnv } from '../core/signing-env.js';
import { withFeatureCheckout } from './feature-checkout.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

const runCheckout = <T>(
  input: Parameters<typeof withFeatureCheckout<T>>[0],
  use: Parameters<typeof withFeatureCheckout<T>>[1],
) => withAmbientEnv(isolatedGitEnv, () => withFeatureCheckout(input, use));

async function commit(repo: string, version: string): Promise<string> {
  await writeFile(join(repo, 'version'), version);
  const sha = withAmbientEnv(isolatedGitEnv, () =>
    tryCommitAllLooseSync(repo, {
      message: version,
      authorName: 'Fixture',
      authorEmail: 'fixture@example.invalid',
    }));
  assert.ok(sha !== undefined);
  return sha;
}

async function fixture(t: TestContext) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await realpath(await mkdtemp(join(cacheRoot, 'feature checkout inv ')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'caller');
  await mkdir(repoRoot);
  assert.notEqual(tryExecGitSyncInProcess(repoRoot, ['init', '--template=', '-b', 'main'], isolatedGitEnv), undefined);
  const baseSha = await commit(repoRoot, 'base');
  const headSha = await commit(repoRoot, 'head');
  await commit(repoRoot, 'later');
  return { repoRoot, runDir: join(root, 'run dir'), baseSha, headSha, operation: 'change' as const };
}

async function snapshot(repo: string) {
  return {
    refs: await withAmbientEnv(isolatedGitEnv, () => execGit(repo, ['for-each-ref'])),
    worktrees: await withAmbientEnv(isolatedGitEnv, () => execGit(repo, ['worktree', 'list', '--porcelain'])),
    head: await readFile(join(repo, '.git', 'HEAD')),
    index: await readFile(join(repo, '.git', 'index')),
    files: await readdir(repo),
    version: await readFile(join(repo, 'version'), 'utf8'),
  };
}

test('damaged checkout metadata invalidates the result without losing its value', async (t) => {
  const input = await fixture(t);
  const before = await snapshot(input.repoRoot);
  const result = await runCheckout(input, async (tree) => {
    await writeFile(join(tree, '.git', 'HEAD'), 'broken');
    return 'observed';
  });
  assert.deepEqual(result, {
    kind: 'completed', value: 'observed', reasons: ['Driver modified the target worktree checkout under test.'],
  });
  assert.deepEqual(await readdir(input.runDir), []);
  assert.deepEqual(await snapshot(input.repoRoot), before);
});

test('a rejected callback still reports changes to both trees before cleanup', async (t) => {
  const input = await fixture(t);
  const result = await runCheckout(input, async (tree) => {
    await writeFile(join(input.repoRoot, 'version'), 'caller change');
    await writeFile(join(tree, 'version'), 'checkout change');
    throw new Error('exercise stopped');
  });
  assert.deepEqual(result, {
    kind: 'failed',
    reasons: [
      'Driver run failed: exercise stopped',
      'Driver modified the target worktree.',
      'Driver modified the target worktree checkout under test.',
    ],
  });
  assert.deepEqual(await readdir(input.runDir), []);
});
