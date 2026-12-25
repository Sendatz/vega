import assert from 'node:assert/strict';

import test from 'node:test';

import { job, setup } from './cli-mission-schedule.test.fixture.js';

test('job-run holds an over-budget child before review while its resource sibling waits and passes', async (t) => {
  const { runJobs, events, reviews, proof } = await setup(t);
  const { code, jobs } = await runJobs([
    job('parent', 'write=parent.txt:3', ['parent.txt']),
    { ...job('child', 'write=child.txt:4 WAIT', ['child.txt']), dependsOn: ['parent'], resources: ['db'] },
    { ...job('grand', 'write=grand.txt:1', ['grand.txt']), dependsOn: ['child'] },
    { ...job('peer', 'write=peer.txt:1 WAIT', ['peer.txt']), dependsOn: ['parent'], resources: ['db'] },
  ], '--parallel', '2', '--max-diff-lines', '3');

  assert.equal(code, 1, JSON.stringify(jobs));
  assert.deepEqual(jobs.map(({ jobId, verdict, attempts }) => [jobId, verdict, attempts.length]),
    [['parent', 'approve', 1], ['child', 'escalate', 1], ['grand', 'escalate', 0], ['peer', 'approve', 1]]);
  const [, child, grand] = jobs;
  assert.ok(child && grand);

  assert.deepEqual(child.blockingReasons, ['Mission scope budget exceeded', 'changed lines 4 exceed budget 3']);
  const gate = child.attempts[0]?.gate;
  assert.equal(gate?.status, 'pass');
  assert.deepEqual(gate.checks.map(({ id, status }) => [id, status]), [['check', 'pass'], ['test', 'pass']]);
  const evidence = gate.checks.find(({ id }) => id === 'test');
  assert.equal(evidence?.command?.command, proof);
  assert.equal(evidence.exitCode, 0);
  assert.match(evidence.stdout ?? '', /^# pass 1$/m);

  assert.equal(grand.summary, 'Skipped: dependency child did not pass');
  assert.deepEqual(events(), ['start parent', 'end parent', 'start child', 'end child', 'start peer', 'end peer']);
  assert.deepEqual(reviews(), ['parent', 'peer']);
});
