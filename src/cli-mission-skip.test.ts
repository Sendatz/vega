import assert from 'node:assert/strict';

import test from 'node:test';

import { job, setup } from './cli-mission-schedule.test.fixture.js';

const parentAndChild = [
  job('parent', 'write=parent.txt'),
  { ...job('child', 'write=child.txt'), dependsOn: ['parent'] },
];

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

test('job-run approves the same parent and dependent when their tests ran and passed', { timeout: 120_000 }, async (t) => {
  const { runJobs, events, reviews, proof } = await setup(t);
  const { code, jobs } = await runJobs(parentAndChild);

  assert.equal(code, 0);
  assert.deepEqual(jobs.map(({ jobId, verdict, attempts }) => [jobId, verdict, attempts.length]),
    [['parent', 'approve', 1], ['child', 'approve', 1]]);
  for (const { attempts } of jobs) {
    const gate = attempts[0]?.gate;
    assert.equal(gate?.status, 'pass');
    assert.deepEqual(gate.checks.map(({ id, status }) => [id, status]), [['check', 'pass'], ['test', 'pass']]);
    const evidence = gate.checks.find(({ id }) => id === 'test');
    assert.equal(evidence?.command?.command, proof);
    assert.equal(evidence.exitCode, 0);
    assert.match(evidence.stdout ?? '', /^ok 1 - Built-in test ran$/m);
    assert.match(evidence.stdout ?? '', /^# pass 1$/m);
    assert.match(evidence.stdout ?? '', /^# skipped 0$/m);
  }

  assert.deepEqual(events(), ['start parent', 'end parent', 'start child', 'end child']);
  assert.deepEqual(reviews(), ['parent', 'child']);
});
