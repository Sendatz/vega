import assert from 'node:assert/strict';

import { existsSync } from 'node:fs';

import { readdir } from 'node:fs/promises';

import { dirname, join } from 'node:path';

import { after, before, test } from 'node:test';

import { withCandidate, type Candidate } from './candidate.js';

import { assertCleanCheckout, commit, enterCandidateCheckoutGitEnv, fixture, git, leaveCandidateCheckoutGitEnv, leftovers, makeDirty, snapshot, workingFiles } from './candidate-checkout.test.fixture.js';

const posixOnly = { skip: process.platform === 'win32' };

before(() => enterCandidateCheckoutGitEnv());

after(() => leaveCandidateCheckoutGitEnv());

test('leaves the candidate without a checkout unless materialize is requested', async (t) => {
  const { input } = await fixture(t);
  await withCandidate(input, async (c) => {
    assert.deepEqual(await readdir(c.repoRoot), ['.git']);
  });
});

test('materializes a fast-forward head without touching a dirty caller', posixOnly, async (t) => {
  const { repo, cache, base, head, input } = await fixture(t);
  await makeDirty(repo);
  const before = await snapshot(repo);
  let external = '';
  await withCandidate({ ...input, materialize: true }, async (c) => {
    external = c.repoRoot;
    assert.equal(dirname(c.repoRoot), cache);
    assert.deepEqual(
      { ...c, repoRoot: '' },
      { repoRoot: '', baseSha: base, headSha: head, trunkSha: base, candidateSha: head, candidateTreeSha: git(repo, 'rev-parse', `${head}^{tree}`), changedPaths: ['gone.txt', 'nested/b.txt'] },
    );
    assert.deepEqual(await workingFiles(c.repoRoot), { 'a.txt': 'a\n', 'nested/b.txt': 'b\n' });
    assertCleanCheckout(c);
  });
  assert.equal(existsSync(external), false);
  assert.deepEqual(await snapshot(repo), before);
});

test('materializes the merge of a diverged trunk and head without touching a dirty caller', posixOnly, async (t) => {
  const { repo, cache, head, input } = await fixture(t);
  const trunk = await commit(repo, { 'trunk.txt': 't\n' });
  await makeDirty(repo);
  const before = await snapshot(repo);
  await withCandidate({ ...input, trunkSha: trunk, materialize: true }, async (c) => {
    assert.equal(git(c.repoRoot, 'log', '-1', '--format=%P', c.candidateSha), `${trunk} ${head}`);
    assert.equal(c.candidateTreeSha, git(c.repoRoot, 'rev-parse', `${c.candidateSha}^{tree}`));
    assert.deepEqual(c.changedPaths, ['gone.txt', 'nested/b.txt']);
    assert.deepEqual(await workingFiles(c.repoRoot), { 'a.txt': 'a\n', 'nested/b.txt': 'b\n', 'trunk.txt': 't\n' });
    assertCleanCheckout(c);
  });
  assert.deepEqual(await leftovers(cache), []);
  assert.deepEqual(await snapshot(repo), before);
});

test('removes a materialized candidate when the callback throws', async (t) => {
  const { repo, cache, input } = await fixture(t);
  const before = await snapshot(repo);
  await assert.rejects(withCandidate({ ...input, materialize: true }, async (c) => {
    assert.equal(existsSync(join(c.repoRoot, 'nested', 'b.txt')), true);
    throw new Error('boom');
  }), /boom/);
  assert.deepEqual(await leftovers(cache), []);
  assert.deepEqual(await snapshot(repo), before);
});

test('refuses to materialize inside the target repository', async (t) => {
  const { repo, input } = await fixture(t);
  await makeDirty(repo);
  const before = await snapshot(repo);
  for (const cacheRoot of [repo, join(repo, 'cache'), join(repo, '.git', 'cache')]) {
    let calls = 0;
    await assert.rejects(withCandidate({ ...input, cacheRoot, materialize: true }, async () => { calls++; }), /outside the target/);
    assert.equal(calls, 0);
  }
  assert.deepEqual(await snapshot(repo), before);
});

test('gives identical parallel calls separate clean checkouts', async (t) => {
  const { repo, cache, head, input } = await fixture(t);
  const before = await snapshot(repo);
  let release = (): void => undefined;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const roots: string[] = [];
  const use = async (c: Candidate): Promise<string> => {
    roots.push(c.repoRoot);
    if (roots.length === 2) release();
    await barrier;
    assertCleanCheckout(c);
    return c.candidateSha;
  };
  const materialized = { ...input, materialize: true } as const;
  assert.deepEqual(await Promise.all([withCandidate(materialized, use), withCandidate(materialized, use)]), [head, head]);
  assert.equal(new Set(roots).size, 2);
  assert.deepEqual(await leftovers(cache), []);
  assert.deepEqual(await snapshot(repo), before);
});
