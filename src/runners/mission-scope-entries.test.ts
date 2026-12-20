import assert from 'node:assert/strict';
import test from 'node:test';
import { approved, attempts, blocked, mission, owning, write } from './mission-scope.test.fixture.js';

test('applies each job own entry, with an empty list denying every change', async (t) => {
  const { report, reviewed } = await mission(t, {
    jobIds: ['constructor', 'open', 'scoped'],
    budget: owning({ constructor: [], scoped: ['scoped.txt'] }),
    build: (cwd, jobId) => write(cwd, `${jobId}.txt`),
  });
  assert.deepEqual(attempts(report), [blocked('constructor.txt: not-allowed'), approved, approved]);
  assert.deepEqual(reviewed, ['open', 'scoped']);
});
