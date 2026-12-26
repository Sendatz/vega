import assert from 'node:assert/strict';

import test from 'node:test';

import { parentAndChild } from './cli-mission-dependency.test.fixture.js';

import { setup } from './cli-mission-schedule.test.fixture.js';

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
