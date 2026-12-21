import assert from 'node:assert/strict';

import { existsSync } from 'node:fs';

import { readFile } from 'node:fs/promises';

import { join } from 'node:path';

import { after, before, test } from 'node:test';

import { withCandidate } from './candidate.js';

import { withLandedCandidate } from './landed-candidate.js';

import {
  commit,
  commitNames,
  commitOrphanLooseSync,
  enterCandidateGitEnv,
  fixture,
  git,
  leaveCandidateGitEnv,
  leftovers,
  mergeFlatTopicLooseSync,
  rejectsWithoutUse,
  snapshot,
  withGraft,
  writeLooseAnnotatedTagSync,
  writeLooseCommitSync,
} from './candidate.test.fixture.js';

before(() => enterCandidateGitEnv());

after(() => leaveCandidateGitEnv());

test('materializes the same merge when a graft hides its first parent', async (t) => {
  const { repo, cache, head: topic } = await fixture(t);
  const parent = await commit(repo, { 'main.txt': 'main\n' });
  const merge = mergeFlatTopicLooseSync(repo, parent, topic, { 'b.txt': 'b\n' });
  const input = { repoRoot: repo, cacheRoot: cache, mergeCommitSha: merge };
  const inspect = () => withLandedCandidate(input, async ({ repoRoot, ...candidate }) => {
    assert.equal(git(repoRoot, 'rev-parse', 'HEAD^1'), parent);
    assert.equal(await readFile(join(repoRoot, 'b.txt'), 'utf8'), 'b\n');
    return candidate;
  });
  const control = await inspect();
  assert.deepEqual(control, {
    baseSha: parent, headSha: merge, trunkSha: parent, candidateSha: merge,
    candidateTreeSha: git(repo, 'rev-parse', 'HEAD^{tree}'), changedPaths: ['b.txt'],
  });
  await withGraft(repo, merge, topic, async () => {
    assert.deepEqual(await inspect(), control);
  });
});

test('rejects ancestry invented by a graft before creating a candidate', async (t) => {
  const { repo, cache, base, input } = await fixture(t);
  const orphan = writeLooseCommitSync(repo, {
    tree: git(repo, 'rev-parse', 'HEAD^{tree}'),
    parents: [],
    message: 'unrelated',
  });
  await withGraft(repo, orphan, base, async () => {
    await rejectsWithoutUse({ ...input, headSha: orphan, materialize: true }, /not an ancestor/);
    assert.equal(existsSync(cache), false);
  });
});

test('rejects missing, abbreviated, non-commit and unrelated input', async (t) => {
  const { repo, cache, input, base, head } = await fixture(t);
  writeLooseAnnotatedTagSync(repo, 'v1', base, 'v1');
  const orphan = commitOrphanLooseSync(repo, 'other', { 'o.txt': 'o\n' });
  await rejectsWithoutUse({ ...input, headSha: '0'.repeat(base.length) }, /commit/);
  await rejectsWithoutUse({ ...input, headSha: head.slice(0, 12) }, /full lowercase/);
  await rejectsWithoutUse({ ...input, headSha: head.toUpperCase() }, /full lowercase/);
  await rejectsWithoutUse({ ...input, headSha: 'topic' }, /full lowercase/);
  await rejectsWithoutUse({ ...input, baseSha: git(repo, 'rev-parse', 'v1') }, /commit/);
  await rejectsWithoutUse({ ...input, baseSha: git(repo, 'rev-parse', `${base}^{tree}`) }, /commit/);
  await rejectsWithoutUse({ ...input, headSha: orphan }, /ancestor/);
  await rejectsWithoutUse({ ...input, trunkSha: orphan }, /ancestor/);
  await rejectsWithoutUse({ ...input, baseSha: head }, /ancestor/);
  assert.deepEqual(await leftovers(cache), []);
});

test('rejects a changed path that is not valid UTF-8 without calling use', async (t) => {
  const { repo, cache, input, base } = await fixture(t);
  const names = [0xfe, 0xff].map((byte) => Buffer.concat([Buffer.from('legacy-'), Buffer.from([byte])]));
  const head = commitNames(repo, base, names);
  const before = await snapshot(repo);
  await rejectsWithoutUse({ ...input, headSha: head }, /not valid UTF-8/);
  assert.deepEqual(await leftovers(cache), []);
  assert.equal(await snapshot(repo), before);
});

test('preserves unusual valid path names exactly', async (t) => {
  const { repo, input, base } = await fixture(t);
  for (const names of [['\uFEFFleading-bom'], ['\n', ' ', ' padded ', 'line\nbreak', 'replacement-\uFFFD']]) {
    const head = commitNames(repo, base, names.map((name) => Buffer.from(name)));
    await withCandidate({ ...input, headSha: head }, async (c) => {
      assert.deepEqual(c.changedPaths, [...names].sort());
    });
  }
});
