import assert from 'node:assert/strict';

import { existsSync } from 'node:fs';

import { mkdir, readFile, writeFile } from 'node:fs/promises';

import { join } from 'node:path';

import { after, before, test } from 'node:test';

import { pathToFileURL } from 'node:url';

import { withCandidate, type Candidate } from './candidate.js';

import { commit, diverge, enterCandidateGitEnv, fixture, git, leaveCandidateGitEnv, leftovers, rejectsWithoutUse, snapshot } from './candidate.test.fixture.js';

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
