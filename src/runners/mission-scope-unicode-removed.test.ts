import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { approved, attempts, mission, nfc, nfd, outside, owning, reported } from './mission-scope.test.fixture.js';

test('denies another Unicode form for a removed or redirected owned path', async (t) => {
  let aliases = false;
  const { report } = await mission(t, {
    jobIds: ['redirected', 'removed'],
    base: [`${nfc}.old`],
    budget: owning({ redirected: [`${nfd}.txt`], removed: [`${nfd}.old`] }),
    build: async (cwd, jobId) => {
      if (jobId === 'removed') return rm(join(cwd, `${nfc}.old`));
      await symlink('tracked.txt', join(cwd, `${nfd}.txt`));
      aliases = existsSync(join(cwd, `${nfc}.txt`));
    },
  });
  assert.deepEqual(attempts(report), [
    aliases || !reported(`${nfd}.txt`).startsWith(nfd) ? outside(reported(`${nfd}.txt`)) : approved,
    outside(`${nfc}.old`),
  ]);
});
