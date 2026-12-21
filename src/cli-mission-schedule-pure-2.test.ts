import assert from 'node:assert/strict';

import { writeFileSync } from 'node:fs';

import test from 'node:test';

import { job, posixOnly, setup } from './cli-mission-schedule.test.fixture.js';

test('mission accepts both run options when the action is implicit', posixOnly, async (t) => {
  const { run, manifest, events, proof } = await setup(t);
  writeFileSync(manifest, JSON.stringify([job('a', 'write=a.txt:5')]));
  const result = await run('mission', '--jobs', manifest, '--builder', 'cheap', '--verifier', 'strong',
    '--parallel', '2', '--max-diff-lines=5', '--test-mode', 'unit', '--svega-bin', proof);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(events(), ['start a', 'end a']);
});

test('job-run allows an unchanged empty scope and leaves undeclared paths unrestricted', posixOnly, async (t) => {
  const { jobRun } = await setup(t);
  const report = await jobRun([job('unchanged', 'inspect', []), job('constructor', 'write=other.txt')]);
  assert.deepEqual(report, { code: 0, jobs: [['unchanged', 'approve', []], ['constructor', 'approve', []]] });
});
