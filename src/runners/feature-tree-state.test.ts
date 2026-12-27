import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { execGit, tryCommitAllLooseSync, tryResolveLooseHeadSync } from '../core/git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from '../core/git-operations.test.fixture.js';
import { withAmbientEnv } from '../core/signing-env.js';
import { testedTreeChanged, worktreeState } from './feature-tree-state.js';

const isolatedGitEnv: NodeJS.ProcessEnv = {
  PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

const runState = (tree: string) => withAmbientEnv(isolatedGitEnv, () => worktreeState(tree));
const runChanged = (tree: string, revision: string) => withAmbientEnv(isolatedGitEnv, () => testedTreeChanged(tree, revision));

describe('testedTreeChanged', () => {
  let scratch = '';
  let count = 0;

  before(async () => {
    await ensureDir(resolveCacheRoot());
    scratch = await realpath(await mkdtemp(join(resolveCacheRoot(), 'feature-tree-state-')));
  });

  after(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  function commit(tree: string, message: string): string {
    const sha = withAmbientEnv(isolatedGitEnv, () =>
      tryCommitAllLooseSync(tree, {
        message,
        authorName: 'Fixture',
        authorEmail: 'fixture@example.invalid',
      }));
    assert.ok(sha !== undefined);
    return sha;
  }

  async function project(): Promise<{ readonly tree: string; readonly revision: string }> {
    count += 1;
    const tree = join(scratch, `project-${count}`);
    await mkdir(join(tree, 'sub'), { recursive: true });
    assert.notEqual(tryExecGitSyncInProcess(tree, ['init', '--initial-branch=main'], isolatedGitEnv), undefined);
    await writeFile(join(tree, 'tracked.txt'), 'one\n');
    await writeFile(join(tree, 'sub', 'nested.txt'), 'nested\n');
    return { tree, revision: commit(tree, 'initial') };
  }

  async function snapshot(tree: string): Promise<unknown> {
    const names = (await readdir(tree, { recursive: true }))
      .filter((name) => name !== '.git' && !name.startsWith('.git/')).sort();
    const files = await Promise.all(names.map(async (name) => [name, await readFile(join(tree, name), 'base64').catch(() => null)]));
    const rev = withAmbientEnv(isolatedGitEnv, () => tryResolveLooseHeadSync(tree));
    assert.ok(rev !== undefined);
    return {
      files,
      index: await readFile(join(tree, '.git', 'index'), 'base64'),
      head: await readFile(join(tree, '.git', 'HEAD'), 'utf8'),
      revision: `${rev}\n`,
      branch: await withAmbientEnv(isolatedGitEnv, () => execGit(tree, ['branch', '--show-current'])),
    };
  }

  async function assertStableVerdict(tree: string, revision: string, changed: boolean): Promise<void> {
    const before = await snapshot(tree);
    assert.equal(await runChanged(tree, revision), changed);
    assert.equal(await runChanged(tree, revision), changed);
    assert.deepEqual(await snapshot(tree), before);
  }

  test('accepts a clean checkout on a branch', async () => {
    const { tree, revision } = await project();
    assert.equal(await runState(tree), '');
    await assertStableVerdict(tree, revision, false);
  });

  test('accepts a clean detached checkout', async () => {
    const { tree, revision } = await project();
    assert.notEqual(tryExecGitSyncInProcess(tree, ['checkout', '--detach'], isolatedGitEnv), undefined);
    await assertStableVerdict(tree, revision, false);
  });

  const dirty: readonly (readonly [string, (tree: string) => Promise<unknown>, string])[] = [
    ['a modified file', (tree) => writeFile(join(tree, 'tracked.txt'), 'two\n'), ' M tracked.txt\0'],
    ['an untracked file', (tree) => writeFile(join(tree, 'new.txt'), 'new\n'), '?? new.txt\0'],
    ['a staged file', async (tree) => {
      await writeFile(join(tree, 'tracked.txt'), 'two\n');
      assert.notEqual(tryExecGitSyncInProcess(tree, ['add', 'tracked.txt'], isolatedGitEnv), undefined);
    }, 'M  tracked.txt\0'],
  ];

  for (const [name, change, state] of dirty) {
    test(`reports ${name}`, async () => {
      const { tree, revision } = await project();
      await change(tree);
      assert.equal(await runState(tree), state);
      await assertStableVerdict(tree, revision, true);
    });
  }
});
