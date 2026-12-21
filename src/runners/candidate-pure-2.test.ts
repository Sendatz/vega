import assert from 'node:assert/strict';

import { existsSync } from 'node:fs';

import { symlink } from 'node:fs/promises';

import { join } from 'node:path';

import { after, before, test } from 'node:test';

import { withCandidate, type Candidate } from './candidate.js';

import { commit, diverge, enterCandidateGitEnv, fixture, git, leaveCandidateGitEnv, rejectsWithoutUse, snapshot } from './candidate.test.fixture.js';

before(() => enterCandidateGitEnv());

after(() => leaveCandidateGitEnv());

test('refuses a cache root behind a dangling symlink into the target', async (t) => {
  const { root, repo, input } = await fixture(t);
  await symlink(join(repo, 'later'), join(root, 'dangling'));
  await rejectsWithoutUse({ ...input, cacheRoot: join(root, 'dangling', 'cache') }, /ENOENT/);
  assert.equal(existsSync(join(repo, 'later')), false);
});

test('merges head into a divergent trunk and points only the external HEAD at it', async (t) => {
  const { repo, input, head } = await fixture(t);
  const trunk = await diverge(repo, { 'trunk.txt': 't\n' });
  const before = await snapshot(repo);
  const run = (): Promise<Candidate> => withCandidate({ ...input, trunkSha: trunk }, async (c) => {
    assert.equal(git(c.repoRoot, 'rev-parse', 'HEAD'), c.candidateSha);
    assert.equal(git(c.repoRoot, 'rev-parse', 'HEAD^{tree}'), c.candidateTreeSha);
    assert.deepEqual(git(c.repoRoot, 'rev-list', '--parents', '-n', '1', c.candidateSha).split(' '), [c.candidateSha, trunk, head]);
    assert.deepEqual(git(c.repoRoot, 'ls-tree', '--name-only', c.candidateTreeSha).split('\n'), ['a.txt', 'b.txt', 'trunk.txt']);
    assert.deepEqual(c.changedPaths, ['b.txt']);
    return c;
  });
  const first = await run();
  const second = await run();
  assert.equal(first.candidateSha, second.candidateSha);
  assert.match(first.candidateSha, /^[0-9a-f]{40}$/);
  assert.equal(await snapshot(repo), before);
});

test('lists old and new rename paths and deletions in order', async (t) => {
  const { repo, input } = await fixture(t);
  const base = await diverge(repo, { 'old.txt': 'same content\n', 'gone.txt': 'g\n' });
  git(repo, 'checkout', '-q', '-b', 'rename');
  git(repo, 'mv', 'old.txt', 'new name.txt');
  git(repo, 'rm', '-q', 'gone.txt');
  const head = await commit(repo, {});
  const trunk = await diverge(repo, { 'trunk.txt': 't\n' });
  await withCandidate({ ...input, baseSha: base, headSha: head, trunkSha: trunk }, async (c) => {
    assert.deepEqual(c.changedPaths, ['gone.txt', 'new name.txt', 'old.txt']);
  });
});

test('uses trunk when it already contains head', async (t) => {
  const { repo, input, base } = await fixture(t);
  const trunk = await diverge(repo, { 'trunk.txt': 't\n' });
  await withCandidate({ ...input, headSha: base, trunkSha: trunk }, async (c) => {
    assert.equal(c.candidateSha, trunk);
    assert.equal(git(c.repoRoot, 'rev-parse', 'HEAD'), trunk);
    assert.deepEqual(c.changedPaths, []);
  });
});
