import assert from 'node:assert/strict';
import test from 'node:test';
import { attempts, blocked, mission, owning, write } from './mission-scope.test.fixture.js';

test('leaves jobs without an own entry unrestricted', async (t) => {
  const inherited: Record<string, readonly string[]> = Object.create({ fix: [] });
  const { report, reviewed } = await mission(t, {
    jobIds: ['constructor', 'fix'],
    budget: owning(inherited),
    build: (cwd, jobId) => write(cwd, `${jobId}.txt`),
  });
  assert.equal(report.status, 'pass', JSON.stringify(report.jobs));
  assert.deepEqual(reviewed, ['constructor', 'fix']);
});

test('keeps the global line limit on changes a job owns', async (t) => {
  const { report, reviewed } = await mission(t, {
    budget: owning({ fix: ['tracked.txt'] }, { maxDiffLines: 1 }),
    build: (cwd) => write(cwd, 'tracked.txt', 'one\ntwo\n'),
  });
  assert.deepEqual(attempts(report), [blocked('changed lines 3 exceed budget 1')]);
  assert.deepEqual(reviewed, []);
});
