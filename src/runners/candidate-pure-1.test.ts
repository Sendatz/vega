import assert from 'node:assert/strict';

import { existsSync } from 'node:fs';

import { mkdir, readdir, symlink, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { after, before, test } from 'node:test';

import { withCandidate } from './candidate.js';

import { commit, enterCandidateGitEnv, fixture, git, leaveCandidateGitEnv, leftovers, rejectsWithoutUse, snapshot } from './candidate.test.fixture.js';

before(() => enterCandidateGitEnv());

after(() => leaveCandidateGitEnv());

test('fast forward yields head in an external repository and leaves the target untouched', async (t) => {
  const { repo, cache, base, head, input } = await fixture(t);
  await writeFile(join(repo, 'a.txt'), 'dirty\n');
  await writeFile(join(repo, 'untracked.txt'), 'u\n');
  const before = await snapshot(repo);
  let external = '';
  const result = await withCandidate(input, async (c) => {
    external = c.repoRoot;
    assert.ok(c.repoRoot.startsWith(join(cache, '/')));
    assert.deepEqual(
      { ...c, repoRoot: '' },
      { repoRoot: '', baseSha: base, headSha: head, trunkSha: base, candidateSha: head, candidateTreeSha: git(repo, 'rev-parse', `${head}^{tree}`), changedPaths: ['b.txt'] },
    );
    assert.equal(git(c.repoRoot, 'rev-parse', 'HEAD'), head);
    assert.equal(git(c.repoRoot, 'cat-file', 'blob', `${c.candidateSha}:b.txt`), 'b');
    assert.equal(git(c.repoRoot, 'remote'), '');
    return 'value';
  });
  assert.equal(result, 'value');
  assert.equal(existsSync(external), false);
  assert.equal(await snapshot(repo), before);
});

test('cleans up when the callback throws', async (t) => {
  const { cache, input } = await fixture(t);
  await assert.rejects(withCandidate(input, async () => { throw new Error('boom'); }), /boom/);
  assert.deepEqual(await leftovers(cache), []);
});

test('works from a linked worktree with commits no ref reaches', async (t) => {
  const { root, repo, input, base } = await fixture(t);
  const linked = join(root, 'linked');
  git(repo, 'worktree', 'add', '-q', '--detach', linked, base);
  const local = await commit(linked, { 'local.txt': 'l\n' });
  await withCandidate({ ...input, repoRoot: linked, headSha: local }, async (c) => {
    assert.equal(c.candidateSha, local);
    assert.deepEqual(c.changedPaths, ['local.txt']);
  });
});

test('ignores repository environment variables inherited from a git hook', async (t) => {
  const { root, input, head } = await fixture(t);
  const saved = process.env['GIT_DIR'];
  process.env['GIT_DIR'] = join(root, 'elsewhere');
  try {
    assert.equal(await withCandidate(input, async (c) => c.candidateSha), head);
  } finally {
    if (saved === undefined) delete process.env['GIT_DIR'];
    else process.env['GIT_DIR'] = saved;
  }
});

test('refuses a cache root physically inside the target repository', async (t) => {
  const { root, repo, input, base } = await fixture(t);
  const linked = join(root, 'linked');
  git(repo, 'worktree', 'add', '-q', '--detach', linked, base);
  await symlink(repo, join(root, 'alias'));
  await mkdir(join(repo, 'sub'));
  await symlink(join(repo, 'sub'), join(root, 'deep-alias'));
  const inside = [
    repo,
    join(repo, 'cache'),
    join(repo, '.git', 'cache'),
    join(linked, 'cache'),
    join(root, 'alias', 'cache'),
    join(root, 'deep-alias', 'cache'),
    ...(existsSync(join(root, 'repo')) ? [join(root, 'repo', 'cache')] : []),
  ];
  for (const cacheRoot of inside) {
    await rejectsWithoutUse({ ...input, cacheRoot }, /outside the target repository/);
  }
  for (const directory of [repo, join(repo, '.git'), linked, join(repo, 'sub')]) {
    assert.equal((await readdir(directory)).some((name) => name === 'cache' || name.startsWith('candidate-')), false, directory);
  }
});
