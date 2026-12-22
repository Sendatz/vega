import assert from 'node:assert/strict';

import test from 'node:test';

import { job, posixOnly, setup } from './cli-mission-schedule.test.fixture.js';

test('plan-waves and job-run dispatch the same ordered dependency waves', posixOnly, async (t) => {
  const { assertParity } = await setup(t);
  await assertParity([
    { ...job('child', 'inspect'), dependsOn: ['parent'], ownedPaths: ['child.txt'] },
    job('parent', 'inspect', ['parent.txt']),
  ], [['parent'], ['child']]);
});

test('job-run allows an unchanged empty scope and leaves undeclared paths unrestricted', posixOnly, async (t) => {
  const { jobRun } = await setup(t);
  const report = await jobRun([job('unchanged', 'inspect', []), job('constructor', 'write=other.txt')]);
  assert.deepEqual(report, { code: 0, jobs: [['unchanged', 'approve', []], ['constructor', 'approve', []]] });
});
