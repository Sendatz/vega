import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { execGit, tryCommitAllLooseSync, tryResolveLooseHeadSync } from '../core/git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from '../core/git-operations.test.fixture.js';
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
  const root = await realpath(await mkdtemp(join(cacheRoot, 'feature checkout dirty ')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'caller');
  await mkdir(repoRoot);
  assert.notEqual(tryExecGitSyncInProcess(repoRoot, ['init', '--template=', '-b', 'main'], isolatedGitEnv), undefined);
  const baseSha = await commit(repoRoot, 'base');
  const headSha = await commit(repoRoot, 'head');
  await commit(repoRoot, 'later');
  return { repoRoot, runDir: join(root, 'run dir'), baseSha, headSha, operation: 'change' as const };
}

for (const [name, status] of [['version', ' M version\0'], ['draft', '?? draft\0']] as const) {
  test(`reports a second edit to ${name} despite unchanged Git status and keeps the exit code`, async (t) => {
    const input = await fixture(t);
    const file = join(input.repoRoot, name);
    const porcelain = () => withAmbientEnv(isolatedGitEnv, () =>
      execGit(input.repoRoot, ['--no-optional-locks', 'status', '--porcelain=v1', '-z']));
    await writeFile(file, 'draft A');
    assert.equal(await porcelain(), status);
    const result = await runCheckout(input, async () => {
      await writeFile(file, 'draft B');
      return { exitCode: 1 };
    });
    assert.equal(await porcelain(), status);
    assert.equal(await readFile(file, 'utf8'), 'draft B');
    assert.deepEqual(result, {
      kind: 'completed', value: { exitCode: 1 }, reasons: ['Driver modified the target worktree.'],
    });
    assert.deepEqual(await readdir(input.runDir), []);
  });
}

test('a rejected callback reports a branch switch even when the caller stays clean at the same commit', async (t) => {
  const input = await fixture(t);
  const { repoRoot } = input;
  const head = withAmbientEnv(isolatedGitEnv, () => tryResolveLooseHeadSync(repoRoot));
  assert.ok(head !== undefined);
  const result = await runCheckout({ ...input, operation: 'baseline' }, async () => {
    assert.notEqual(tryExecGitSyncInProcess(repoRoot, ['switch', '-qc', 'topic'], isolatedGitEnv), undefined);
    throw new Error('exercise exited with 1');
  });
  assert.equal(withAmbientEnv(isolatedGitEnv, () => tryResolveLooseHeadSync(repoRoot)), head);
  assert.equal((await withAmbientEnv(isolatedGitEnv, () => execGit(repoRoot, ['branch', '--show-current']))).trim(), 'topic');
  assert.equal(await withAmbientEnv(isolatedGitEnv, () => execGit(repoRoot, ['status', '--porcelain'])), '');
  assert.deepEqual(result, {
    kind: 'failed', reasons: ['Driver run failed: exercise exited with 1', 'Driver modified the target worktree.'],
  });
  assert.deepEqual(await readdir(input.runDir), []);
});
