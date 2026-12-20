import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { execGit, tryCommitAllLooseSync, tryExecGitSyncInProcess, tryResolveLooseHeadSync } from '../core/git.js';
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
    scratch = await realpath(await mkdtemp(join(resolveCacheRoot(), 'feature-tree-state-err-')));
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

  test('accepts a clean checkout whose file times moved, without refreshing the index', async () => {
    const { tree, revision } = await project();
    await utimes(join(tree, 'tracked.txt'), new Date(0), new Date(0));
    await assertStableVerdict(tree, revision, false);
  });

  test('reports a deleted file', async () => {
    const { tree, revision } = await project();
    await unlink(join(tree, 'tracked.txt'));
    assert.equal(await runState(tree), ' D tracked.txt\0');
    await assertStableVerdict(tree, revision, true);
  });

  test('reports untracked files even when the repository hides them from status', async () => {
    const { tree, revision } = await project();
    assert.notEqual(tryExecGitSyncInProcess(tree, ['config', 'status.showUntrackedFiles', 'no'], isolatedGitEnv), undefined);
    await mkdir(join(tree, 'extra'));
    await writeFile(join(tree, 'extra', 'new.txt'), 'new\n');
    assert.equal(await runState(tree), '?? extra/new.txt\0');
    await assertStableVerdict(tree, revision, true);
  });

  test('reports a clean checkout of another revision', async () => {
    const { tree, revision } = await project();
    await writeFile(join(tree, 'tracked.txt'), 'two\n');
    const next = commit(tree, 'second');
    await assertStableVerdict(tree, revision, true);
    await assertStableVerdict(tree, next, false);
  });

  test('reports a subdirectory given as the root', async () => {
    const { tree, revision } = await project();
    assert.equal(await runChanged(join(tree, 'sub'), revision), true);
  });

  test('reports a missing directory', async () => {
    const { revision } = await project();
    const missing = join(scratch, 'missing');
    await assert.rejects(runState(missing));
    assert.equal(await runChanged(missing, revision), true);
  });

  test('reports an unrelated repository at a different revision', async () => {
    const { revision } = await project();
    const other = await project();
    await writeFile(join(other.tree, 'tracked.txt'), 'other\n');
    commit(other.tree, 'other');
    assert.equal(await runChanged(other.tree, revision), true);
  });

  test('reports a directory without usable Git state instead of treating it as clean', async () => {
    const { tree, revision } = await project();
    const plain = join(tree, '..', `plain-${count}`);
    await mkdir(plain);
    await writeFile(join(plain, '.git'), 'gitdir: nowhere\n');
    await assert.rejects(runState(plain));
    assert.equal(await runChanged(plain, revision), true);
  });
});
