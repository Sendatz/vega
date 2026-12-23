import assert from 'node:assert/strict';

import { rename } from 'node:fs/promises';

import { join } from 'node:path';

import { after, before, test } from 'node:test';

import { withCandidate } from './candidate.js';

import { commit, enterCandidateGitEnv, fixture, git, leaveCandidateGitEnv, rejectsWithoutUse } from './candidate.test.fixture.js';

before(() => enterCandidateGitEnv());

after(() => leaveCandidateGitEnv());

for (const name of ['"quoted"', 'spaced dir ', 'ユニコード']) {
  test(`reads source objects from a checkout path containing ${JSON.stringify(name)}`, { skip: process.platform === 'win32' && name === '"quoted"' }, async (t) => {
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
