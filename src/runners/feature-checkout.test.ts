import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { execGit } from '../core/git.js';
import { withFeatureCheckout } from './feature-checkout.js';

for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
process.env['GIT_CONFIG_GLOBAL'] = '/dev/null';
process.env['GIT_CONFIG_NOSYSTEM'] = '1';
process.env['GIT_ATTR_NOSYSTEM'] = '1';

async function commit(repo: string, version: string): Promise<string> {
  await writeFile(join(repo, 'version'), version);
  await execGit(repo, ['add', 'version']);
  await execGit(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', version]);
  return (await execGit(repo, ['rev-parse', 'HEAD'])).trim();
}

async function fixture(t: TestContext) {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = await realpath(await mkdtemp(join(cacheRoot, 'feature checkout ')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, 'caller');
  await mkdir(repoRoot);
  await execGit(repoRoot, ['init', '--template=', '-b', 'main']);
  const baseSha = await commit(repoRoot, 'base');
  const headSha = await commit(repoRoot, 'head');
  await commit(repoRoot, 'later');
  return { repoRoot, runDir: join(root, 'run dir'), baseSha, headSha, operation: 'change' as const };
}

async function snapshot(repo: string) {
  return {
    refs: await execGit(repo, ['for-each-ref']),
    worktrees: await execGit(repo, ['worktree', 'list', '--porcelain']),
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
    const result = await withFeatureCheckout({ ...input, operation }, async (tree) => {
      calls++;
      assert.equal(dirname(tree), runDir);
      assert.equal((await execGit(tree, ['rev-parse', 'HEAD'])).trim(), operation === 'baseline' ? baseSha : headSha);
      assert.deepEqual(await snapshot(repoRoot), before);
      return readFile(join(tree, 'version'), 'utf8');
    });
    assert.deepEqual(result, { kind: 'completed', value: operation === 'baseline' ? 'base' : 'head', reasons: [] });
    assert.equal(calls, 1);
    assert.deepEqual(await readdir(runDir), []);
    assert.deepEqual(await snapshot(repoRoot), before);
  });
}

for (const [name, status] of [['version', ' M version\0'], ['draft', '?? draft\0']] as const) {
  test(`reports a second edit to ${name} despite unchanged Git status and keeps the exit code`, async (t) => {
    const input = await fixture(t);
    const file = join(input.repoRoot, name);
    const porcelain = () => execGit(input.repoRoot, ['--no-optional-locks', 'status', '--porcelain=v1', '-z']);
    await writeFile(file, 'draft A');
    assert.equal(await porcelain(), status);
    const result = await withFeatureCheckout(input, async () => {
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
  const head = await execGit(repoRoot, ['rev-parse', 'HEAD']);
  const result = await withFeatureCheckout({ ...input, operation: 'baseline' }, async () => {
    await execGit(repoRoot, ['switch', '-qc', 'topic']);
    throw new Error('exercise exited with 1');
  });
  assert.equal(await execGit(repoRoot, ['rev-parse', 'HEAD']), head);
  assert.equal((await execGit(repoRoot, ['branch', '--show-current'])).trim(), 'topic');
  assert.equal(await execGit(repoRoot, ['status', '--porcelain']), '');
  assert.deepEqual(result, {
    kind: 'failed', reasons: ['Driver run failed: exercise exited with 1', 'Driver modified the target worktree.'],
  });
  assert.deepEqual(await readdir(input.runDir), []);
});

test('a dirty baseline is blocked before allocating a checkout or invoking the callback', async (t) => {
  const input = await fixture(t);
  await writeFile(join(input.repoRoot, 'draft'), 'untracked');
  let calls = 0;
  const result = await withFeatureCheckout({ ...input, operation: 'baseline' }, async () => { calls++; });
  assert.deepEqual(result, {
    kind: 'blocked', reason: 'A baseline run needs a clean target worktree; commit or move uncommitted changes first.',
  });
  assert.equal(calls, 0);
  assert.equal(existsSync(input.runDir), false);
});

for (const failure of ['caller inspection', 'checkout creation']) {
  test(`${failure} failure prevents the callback and returns a reason`, async (t) => {
    const input = await fixture(t);
    if (failure === 'caller inspection') await writeFile(join(input.repoRoot, '.git', 'index'), 'broken');
    const headSha = failure === 'checkout creation' ? '0'.repeat(input.headSha.length) : input.headSha;
    let calls = 0;
    const result = await withFeatureCheckout({ ...input, headSha }, async () => { calls++; });
    assert.equal(result.kind, 'failed');
    assert.ok(result.reasons.some((reason) => reason.trim() !== ''));
    assert.equal(calls, 0);
    assert.equal(existsSync(input.runDir), false);
  });
}

test('a rejected callback still reports changes to both trees before cleanup', async (t) => {
  const input = await fixture(t);
  const result = await withFeatureCheckout(input, async (tree) => {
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

test('damaged checkout metadata invalidates the result without losing its value', async (t) => {
  const input = await fixture(t);
  const before = await snapshot(input.repoRoot);
  const result = await withFeatureCheckout(input, async (tree) => {
    await writeFile(join(tree, '.git', 'HEAD'), 'broken');
    return 'observed';
  });
  assert.deepEqual(result, {
    kind: 'completed', value: 'observed', reasons: ['Driver modified the target worktree checkout under test.'],
  });
  assert.deepEqual(await readdir(input.runDir), []);
  assert.deepEqual(await snapshot(input.repoRoot), before);
});

test('a failed caller recheck keeps an undefined result and still inspects the checkout', async (t) => {
  const input = await fixture(t);
  const result = await withFeatureCheckout(input, async (tree) => {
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

test('cleanup failure retains an undefined result and records the removal failure', async (t) => {
  const input = await fixture(t);
  const result = await withFeatureCheckout(input, async () => {
    await rename(input.runDir, input.runDir + '.moved');
    await writeFile(input.runDir, 'blocks cleanup');
  });
  assert.equal(result.kind, 'completed');
  assert.ok('value' in result);
  assert.equal(result.value, undefined);
  assert.ok(result.reasons.some((reason) => reason.startsWith('Could not remove the tested tree:')));
});
