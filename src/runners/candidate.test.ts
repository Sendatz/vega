import assert from 'node:assert/strict';

import { existsSync } from 'node:fs';

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { after, before, test } from 'node:test';

import { pathToFileURL } from 'node:url';

import { withCandidate, type Candidate } from './candidate.js';

import { withLandedCandidate } from './landed-candidate.js';

import { commit, commitNames, diverge, enterCandidateGitEnv, fixture, git, leaveCandidateGitEnv, leftovers, rejectsWithoutUse, snapshot, withGraft } from './candidate.test.fixture.js';

before(() => enterCandidateGitEnv());

after(() => leaveCandidateGitEnv());

test('works from a shallow checkout', async (t) => {
  const { root, repo, input } = await fixture(t);
  git(repo, 'checkout', '-q', 'topic');
  const next = await commit(repo, { 'c.txt': 'c\n' });
  const shallow = join(root, 'shallow');
  git(root, 'clone', '-q', '--depth', '2', '--branch', 'topic', pathToFileURL(repo).href, shallow);
  const parent = git(shallow, 'rev-parse', 'HEAD~1');
  await withCandidate({ ...input, repoRoot: shallow, baseSha: parent, trunkSha: parent, headSha: next }, async (c: Candidate) => {
    assert.deepEqual(c.changedPaths, ['c.txt']);
    git(c.repoRoot, 'log', '--oneline', c.candidateSha);
  });
});

test('materializes the same merge when a graft hides its first parent', async (t) => {
  const { repo, cache, head: topic } = await fixture(t);
  const parent = await commit(repo, { 'main.txt': 'main\n' });
  git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', 'topic');
  const merge = git(repo, 'rev-parse', 'HEAD');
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
  const orphan = git(repo, 'commit-tree', 'HEAD^{tree}', '-m', 'unrelated');
  await withGraft(repo, orphan, base, async () => {
    await rejectsWithoutUse({ ...input, headSha: orphan, materialize: true }, /not an ancestor/);
    assert.equal(existsSync(cache), false);
  });
});

test('rejects missing, abbreviated, non-commit and unrelated input', async (t) => {
  const { repo, cache, input, base, head } = await fixture(t);
  git(repo, 'tag', '-a', 'v1', '-m', 'v1', base);
  git(repo, 'checkout', '-q', '--orphan', 'other');
  const orphan = await commit(repo, { 'o.txt': 'o\n' });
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

test('blocks a conflicting trunk without calling use', async (t) => {
  const { repo, cache, input } = await fixture(t);
  const trunk = await diverge(repo, { 'b.txt': 'trunk\n' });
  const before = await snapshot(repo);
  await rejectsWithoutUse({ ...input, trunkSha: trunk }, /Merge conflict/);
  assert.deepEqual(await leftovers(cache), []);
  assert.equal(await snapshot(repo), before);
});

test('applies the merge attributes committed on trunk', async (t) => {
  const { repo, input } = await fixture(t);
  const base = await diverge(repo, { '.gitattributes': 'log merge=union\nlock -merge\n', log: '1\n', lock: '1\n2\n3\n4\n5\n' });
  git(repo, 'checkout', '-q', '-b', 'attributes');
  const logHead = await commit(repo, { log: '1\nhead\n' });
  const lockHead = await commit(repo, { lock: 'head\n2\n3\n4\n5\n' });
  const trunk = await diverge(repo, { log: '1\ntrunk\n', lock: '1\n2\n3\n4\ntrunk\n' });
  await withCandidate({ ...input, baseSha: base, headSha: logHead, trunkSha: trunk }, async (c) => {
    assert.equal(git(c.repoRoot, 'cat-file', 'blob', `${c.candidateSha}:log`), '1\ntrunk\nhead');
  });
  await rejectsWithoutUse({ ...input, baseSha: base, headSha: lockHead, trunkSha: trunk }, /Merge conflict/);
});

test('ignores merge attributes configured outside the repository', async (t) => {
  const { root, repo, input } = await fixture(t);
  const trunk = await diverge(repo, { 'b.txt': 'trunk\n' });
  const clean = join(root, 'clean-config');
  const custom = join(root, 'custom-config');
  await mkdir(join(custom, 'git'), { recursive: true });
  await writeFile(join(custom, 'git', 'attributes'), 'b.txt merge=union\n');
  const saved = process.env['XDG_CONFIG_HOME'];
  try {
    for (const config of [clean, custom]) {
      process.env['XDG_CONFIG_HOME'] = config;
      await rejectsWithoutUse({ ...input, trunkSha: trunk }, /Merge conflict/);
    }
  } finally {
    if (saved === undefined) delete process.env['XDG_CONFIG_HOME'];
    else process.env['XDG_CONFIG_HOME'] = saved;
  }
});

test('uses the real head when the merged tree equals the head tree', async (t) => {
  const { repo, input, base } = await fixture(t);
  git(repo, 'checkout', '-q', 'topic');
  const head = await commit(repo, { 'shared.txt': 's\n' });
  const divergent = await diverge(repo, { 'shared.txt': 's\n' });
  git(repo, 'checkout', '-q', '-b', 'ahead', head);
  const containing = await commit(repo, {});
  for (const trunk of [divergent, containing]) {
    await withCandidate({ ...input, baseSha: base, headSha: head, trunkSha: trunk }, async (c) => {
      assert.equal(c.candidateSha, head);
      assert.equal(c.candidateTreeSha, git(repo, 'rev-parse', `${head}^{tree}`));
      assert.equal(git(c.repoRoot, 'rev-parse', 'HEAD'), head);
    });
  }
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

test('keeps global hooks away from Git run by the callback', async (t) => {
  const { root, repo, input } = await fixture(t);
  const hooks = join(root, 'hooks');
  const marker = join(root, 'hook-ran');
  await mkdir(hooks);
  await writeFile(join(hooks, 'reference-transaction'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  const globalConfig = join(root, 'gitconfig');
  await writeFile(globalConfig, `[core]\n\thooksPath = ${hooks}\n`);
  const sourceConfig = await readFile(join(repo, '.git', 'config'), 'utf8');
  const saved = process.env['GIT_CONFIG_GLOBAL'];
  process.env['GIT_CONFIG_GLOBAL'] = globalConfig;
  try {
    await withCandidate(input, async (c) => { git(c.repoRoot, 'update-ref', 'refs/heads/probe', c.candidateSha); });
    assert.equal(existsSync(marker), false);
    git(repo, 'update-ref', 'refs/heads/probe', input.headSha);
    assert.equal(existsSync(marker), true);
  } finally {
    if (saved === undefined) delete process.env['GIT_CONFIG_GLOBAL'];
    else process.env['GIT_CONFIG_GLOBAL'] = saved;
  }
  assert.equal(await readFile(join(repo, '.git', 'config'), 'utf8'), sourceConfig);
  assert.equal(await readFile(globalConfig, 'utf8'), `[core]\n\thooksPath = ${hooks}\n`);
});

for (const name of ['line\nbreak', 'carriage\rreturn', 'back\\slash\\n', '"quoted"', 'spaced dir ', 'ユニコード']) {
  test(`reads source objects from a checkout path containing ${JSON.stringify(name)}`, async (t) => {
    const { root, repo, input, base, head } = await fixture(t);
    const renamed = join(root, name);
    await rename(repo, renamed);
    const linked = join(root, `linked ${name}`);
    git(renamed, 'worktree', 'add', '-q', '--detach', linked, head);
    const local = await commit(linked, { 'local.txt': 'l\n' });
    for (const repoRoot of [renamed, linked]) {
      await withCandidate({ ...input, repoRoot, headSha: local }, async (c) => {
        assert.equal(git(c.repoRoot, 'rev-parse', 'HEAD'), local);
        assert.equal(git(c.repoRoot, 'cat-file', 'blob', `${base}:a.txt`), 'a');
        git(c.repoRoot, 'fsck', '--connectivity-only');
      });
    }
    await rejectsWithoutUse({ ...input, repoRoot: renamed, headSha: '0'.repeat(base.length) }, /commit/);
    assert.equal(git(renamed, 'status', '--porcelain'), '');
  });
}
