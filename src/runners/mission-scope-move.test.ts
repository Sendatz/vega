import assert from 'node:assert/strict';
import test from 'node:test';
import { approved, attempts, blocked, mission, move, owning, write } from './mission-scope.test.fixture.js';

test('passes a move inside owned paths on to the verifier', async (t) => {
  const { report, reviewed } = await mission(t, {
    base: ['owned/before.txt'],
    budget: owning({ fix: ['owned'] }),
    build: (cwd) => move(cwd, 'owned/before.txt', 'owned/nested/after.txt'),
  });
  assert.equal(report.status, 'pass', JSON.stringify(report.jobs));
  assert.deepEqual(attempts(report), [approved]);
  assert.deepEqual(reviewed, ['fix']);
});

test('lists ownership reasons ahead of the global scope and line limit', async (t) => {
  const { report, reviewed } = await mission(t, {
    budget: owning({ fix: ['tracked.txt'] }, { forbiddenPaths: ['secret.txt'], maxDiffLines: 1 }),
    build: (cwd) => write(cwd, 'secret.txt', 'one\ntwo\n'),
  });
  assert.deepEqual(attempts(report), [blocked(
    'secret.txt: not-allowed', 'secret.txt: forbidden', 'changed lines 2 exceed budget 1',
  )]);
  assert.deepEqual(reviewed, []);
});
