import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess } from '../core/git.js';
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
  const root = await realpath(await mkdtemp(join(cacheRoot, 'feature checkout err ')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'caller');
  await mkdir(repoRoot);
  assert.notEqual(tryExecGitSyncInProcess(repoRoot, ['init', '--template=', '-b', 'main'], isolatedGitEnv), undefined);
  const baseSha = await commit(repoRoot, 'base');
  const headSha = await commit(repoRoot, 'head');
  await commit(repoRoot, 'later');
  return { repoRoot, runDir: join(root, 'run dir'), baseSha, headSha, operation: 'change' as const };
}

for (const failure of ['caller inspection', 'checkout creation']) {
  test(`${failure} failure prevents the callback and returns a reason`, async (t) => {
    const input = await fixture(t);
    if (failure === 'caller inspection') await writeFile(join(input.repoRoot, '.git', 'index'), 'broken');
    const headSha = failure === 'checkout creation' ? '0'.repeat(input.headSha.length) : input.headSha;
    let calls = 0;
    const result = await runCheckout({ ...input, headSha }, async () => { calls++; });
    assert.equal(result.kind, 'failed');
    assert.ok(result.reasons.some((reason) => reason.trim() !== ''));
    assert.equal(calls, 0);
    assert.equal(existsSync(input.runDir), false);
  });
}

test('a failed caller recheck keeps an undefined result and still inspects the checkout', async (t) => {
  const input = await fixture(t);
  const result = await runCheckout(input, async (tree) => {
    await writeFile(join(input.repoRoot, '.git', 'index'), 'broken');
    await writeFile(join(tree, 'untracked'), 'new');
  });
  assert.equal(result.kind, 'completed');
  assert.ok('value' in result);
  assert.equal(result.value, undefined);
  assert.equal(result.reasons.length, 2);
  assert.match(result.reasons[0] ?? '', /target worktree/);
  assert.equal(result.reasons[1], 'Driver modified the target worktree checkout under test.');
  assert.deepEqual(await readdir(input.runDir), []);
});

test('cleanup failure retains an undefined result and records the removal failure', { skip: process.platform === 'win32' }, async (t) => {
  const input = await fixture(t);
  const result = await runCheckout(input, async () => {
    await rename(input.runDir, input.runDir + '.moved');
    await writeFile(input.runDir, 'blocks cleanup');
  });
  assert.equal(result.kind, 'completed');
  assert.ok('value' in result);
  assert.equal(result.value, undefined);
  assert.ok(result.reasons.some((reason) => reason.startsWith('Could not remove the tested tree:')));
});
