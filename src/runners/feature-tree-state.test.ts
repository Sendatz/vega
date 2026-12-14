import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { execGit } from '../core/git.js';
import { testedTreeChanged, worktreeState } from './feature-tree-state.js';

let scratch = '';
let count = 0;

before(async () => {
  await ensureDir(resolveCacheRoot());
  scratch = await realpath(await mkdtemp(join(resolveCacheRoot(), 'feature-tree-state-')));
});

after(async () => {
  await rm(scratch, { recursive: true, force: true });
});

async function commit(tree: string, message: string): Promise<string> {
  await execGit(tree, ['add', '-A']);
  await execGit(tree, [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '--no-verify', '-m', message,
  ]);
  return (await execGit(tree, ['rev-parse', 'HEAD'])).trim();
}

async function project(): Promise<{ readonly tree: string; readonly revision: string }> {
  count += 1;
  const tree = join(scratch, `project-${count}`);
  await mkdir(join(tree, 'sub'), { recursive: true });
  await execGit(tree, ['init', '--initial-branch=main']);
  await writeFile(join(tree, 'tracked.txt'), 'one\n');
  await writeFile(join(tree, 'sub', 'nested.txt'), 'nested\n');
  return { tree, revision: await commit(tree, 'initial') };
}

async function snapshot(tree: string): Promise<unknown> {
  const names = (await readdir(tree, { recursive: true }))
    .filter((name) => name !== '.git' && !name.startsWith('.git/')).sort();
  const files = await Promise.all(names.map(async (name) => [name, await readFile(join(tree, name), 'base64').catch(() => null)]));
  return {
    files,
    index: await readFile(join(tree, '.git', 'index'), 'base64'),
    head: await readFile(join(tree, '.git', 'HEAD'), 'utf8'),
    revision: await execGit(tree, ['rev-parse', 'HEAD']),
    branch: await execGit(tree, ['branch', '--show-current']),
  };
}

async function assertStableVerdict(tree: string, revision: string, changed: boolean): Promise<void> {
  const before = await snapshot(tree);
  assert.equal(await testedTreeChanged(tree, revision), changed);
  assert.equal(await testedTreeChanged(tree, revision), changed);
  assert.deepEqual(await snapshot(tree), before);
}

describe('testedTreeChanged', () => {
  test('accepts a clean checkout on a branch', async () => {
    const { tree, revision } = await project();
    assert.equal(await worktreeState(tree), '');
    await assertStableVerdict(tree, revision, false);
  });

  test('accepts a clean detached checkout', async () => {
    const { tree, revision } = await project();
    await execGit(tree, ['checkout', '--detach']);
    await assertStableVerdict(tree, revision, false);
  });

  test('accepts a clean checkout whose file times moved, without refreshing the index', async () => {
    const { tree, revision } = await project();
    await utimes(join(tree, 'tracked.txt'), new Date(0), new Date(0));
    await assertStableVerdict(tree, revision, false);
  });

  const dirty: readonly (readonly [string, (tree: string) => Promise<unknown>, string])[] = [
    ['a modified file', (tree) => writeFile(join(tree, 'tracked.txt'), 'two\n'), ' M tracked.txt\0'],
    ['an untracked file', (tree) => writeFile(join(tree, 'new.txt'), 'new\n'), '?? new.txt\0'],
    ['a staged file', async (tree) => {
      await writeFile(join(tree, 'tracked.txt'), 'two\n');
      await execGit(tree, ['add', 'tracked.txt']);
    }, 'M  tracked.txt\0'],
    ['a deleted file', (tree) => unlink(join(tree, 'tracked.txt')), ' D tracked.txt\0'],
  ];

  for (const [name, change, state] of dirty) {
    test(`reports ${name}`, async () => {
      const { tree, revision } = await project();
      await change(tree);
      assert.equal(await worktreeState(tree), state);
      await assertStableVerdict(tree, revision, true);
    });
  }

  test('reports untracked files even when the repository hides them from status', async () => {
    const { tree, revision } = await project();
    await execGit(tree, ['config', 'status.showUntrackedFiles', 'no']);
    await mkdir(join(tree, 'extra'));
    await writeFile(join(tree, 'extra', 'new.txt'), 'new\n');
    assert.equal(await worktreeState(tree), '?? extra/new.txt\0');
    await assertStableVerdict(tree, revision, true);
  });

  test('reports a clean checkout of another revision', async () => {
    const { tree, revision } = await project();
    await writeFile(join(tree, 'tracked.txt'), 'two\n');
    const next = await commit(tree, 'second');
    await assertStableVerdict(tree, revision, true);
    await assertStableVerdict(tree, next, false);
  });

  test('reports a subdirectory given as the root', async () => {
    const { tree, revision } = await project();
    assert.equal(await testedTreeChanged(join(tree, 'sub'), revision), true);
  });

  test('reports a missing directory', async () => {
    const { revision } = await project();
    const missing = join(scratch, 'missing');
    await assert.rejects(worktreeState(missing));
    assert.equal(await testedTreeChanged(missing, revision), true);
  });

  test('reports an unrelated repository at a different revision', async () => {
    const { revision } = await project();
    const other = await project();
    await writeFile(join(other.tree, 'tracked.txt'), 'other\n');
    await commit(other.tree, 'other');
    assert.equal(await testedTreeChanged(other.tree, revision), true);
  });

  test('reports a directory without usable Git state instead of treating it as clean', async () => {
    const { tree, revision } = await project();
    const plain = join(tree, '..', `plain-${count}`);
    await mkdir(plain);
    await writeFile(join(plain, '.git'), 'gitdir: nowhere\n');
    await assert.rejects(worktreeState(plain));
    assert.equal(await testedTreeChanged(plain, revision), true);
  });
});
