import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { execGit, tryCommitAllLooseSync, tryExecGitSyncInProcess, tryResolveLooseHeadSync } from '../core/git.js';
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
  const root = await realpath(await mkdtemp(join(cacheRoot, 'feature checkout ')));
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

for (const operation of ['baseline', 'change'] as const) {
  test(`${operation} runs once at the selected revision and preserves the caller and refs`, async (t) => {
    const input = await fixture(t);
    const { repoRoot, runDir, baseSha, headSha } = input;
    if (operation === 'change') await writeFile(join(repoRoot, 'version'), 'draft');
    const before = await snapshot(repoRoot);
    let calls = 0;
    const result = await runCheckout({ ...input, operation }, async (tree) => {
      calls++;
      assert.equal(dirname(tree), runDir);
      assert.equal(tryResolveLooseHeadSync(tree), operation === 'baseline' ? baseSha : headSha);
      assert.deepEqual(await snapshot(repoRoot), before);
      return readFile(join(tree, 'version'), 'utf8');
    });
    assert.deepEqual(result, { kind: 'completed', value: operation === 'baseline' ? 'base' : 'head', reasons: [] });
    assert.equal(calls, 1);
    assert.deepEqual(await readdir(runDir), []);
    assert.deepEqual(await snapshot(repoRoot), before);
  });
}

test('a dirty baseline is blocked before allocating a checkout or invoking the callback', async (t) => {
  const input = await fixture(t);
  await writeFile(join(input.repoRoot, 'draft'), 'untracked');
  let calls = 0;
  const result = await runCheckout({ ...input, operation: 'baseline' }, async () => { calls++; });
  assert.deepEqual(result, {
    kind: 'blocked', reason: 'A baseline run needs a clean target worktree; commit or move uncommitted changes first.',
  });
  assert.equal(calls, 0);
  assert.equal(existsSync(input.runDir), false);
});
