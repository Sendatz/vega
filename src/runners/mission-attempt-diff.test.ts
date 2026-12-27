import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { approved, attempts, blocked, mission, write } from './mission-scope.test.fixture.js';

test('counts deletions toward the line limit while the gate reports only added lines', async (t) => {
  const added = new Map([['over', 3], ['limit', 2]]);
  const { report, reviewed } = await mission(t, {
    jobIds: [...added.keys()],
    budget: { maxDiffLines: 3 },
    build: async (cwd, jobId) => {
      await rm(join(cwd, 'tracked.txt'));
      await write(cwd, 'new.txt', 'added\n'.repeat(added.get(jobId) ?? 0));
      await write(cwd, 'data.bin', '\0\n\0\n');
    },
  });
  assert.deepEqual(attempts(report), [blocked('changed lines 4 exceed budget 3'), approved]);
  assert.deepEqual(reviewed, ['limit']);
  for (const { jobId, baseSha, attempts: rounds } of report.jobs) {
    assert.deepEqual(rounds.map(({ gate }) => gate?.diff), [
      { baseSha, changedFiles: ['data.bin', 'new.txt', 'tracked.txt'], addedLines: added.get(jobId) },
    ]);
    assert.deepEqual(rounds.map(({ gate }) => Object.keys(gate ?? {}).sort()), [
      ['checks', 'diff', 'jobId', 'runId', 'status', 'treeSha'],
    ]);
  }
});
