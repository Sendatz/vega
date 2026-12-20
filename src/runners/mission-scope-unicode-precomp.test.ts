import assert from 'node:assert/strict';
import test from 'node:test';
import { execGit } from '../core/git.js';
import { approved, attempts, mission, nfc, nfd, outside, owning, write } from './mission-scope.test.fixture.js';

test('keeps distinct Unicode spellings apart when precomposition is disabled', async (t) => {
  const { report } = await mission(t, {
    jobIds: ['literal', 'other'],
    prepare: async (repoRoot) => { await execGit(repoRoot, ['config', 'core.precomposeunicode', 'false']); },
    budget: owning({ literal: [`${nfd}.txt`], other: [`${nfc}.txt`] }),
    build: (cwd) => write(cwd, `${nfd}.txt`),
  });
  assert.deepEqual(attempts(report), [approved, outside(`${nfd}.txt`)]);
});
