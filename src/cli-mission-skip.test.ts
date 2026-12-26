import assert from 'node:assert/strict';

import test from 'node:test';

import { parentAndChild } from './cli-mission-dependency.test.fixture.js';

import { setup } from './cli-mission-schedule.test.fixture.js';

test('job-run refuses a job whose tests were all skipped and never dispatches its dependent', { timeout: 120_000 }, async (t) => {
  const { runJobs, events, reviews, proof } = await setup(t, { allTestsSkipped: true });
  const { code, jobs: [parent, child] } = await runJobs(parentAndChild);

  assert.equal(code, 1);
  assert.ok(parent && child);

  assert.equal(parent.jobId, 'parent');
  assert.equal(parent.verdict, 'escalate');
  assert.equal(parent.attempts.length, 1);
  const gate = parent.attempts[0]?.gate;
  assert.equal(gate?.status, 'fail');
  assert.deepEqual(gate.checks.map(({ id, status }) => [id, status]), [['check', 'pass'], ['test', 'fail']]);
  const evidence = gate.checks.find(({ id }) => id === 'test');
  assert.equal(evidence?.command?.command, proof);
  assert.equal(evidence.exitCode, 0);
  assert.equal(evidence.summary, 'Test execution evidence was not proven (skipped).');
  assert.match(evidence.stdout ?? '', /^ok 1 - Built-in test ran # SKIP$/m);
  assert.match(evidence.stdout ?? '', /^# pass 0$/m);
  assert.match(evidence.stdout ?? '', /^# skipped 1$/m);

  assert.equal(child.jobId, 'child');
  assert.equal(child.verdict, 'escalate');
  assert.equal(child.summary, 'Skipped: dependency parent did not pass');
  assert.deepEqual(child.attempts, []);

  assert.deepEqual(events(), ['start parent', 'end parent']);
  assert.deepEqual(reviews(), []);
});
