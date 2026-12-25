import assert from 'node:assert/strict';

import test from 'node:test';

import { job, outside, posixOnly, setup } from './cli-mission-schedule.test.fixture.js';

test('job-run allows an unchanged empty scope and leaves undeclared paths unrestricted', posixOnly, async (t) => {
  const { jobRun, reviews } = await setup(t);
  const report = await jobRun([job('unchanged', 'inspect', []), job('constructor', 'write=other.txt')]);
  assert.deepEqual(report, { code: 0, jobs: [['unchanged', 'approve', []], ['constructor', 'approve', []]] });
  assert.deepEqual(reviews(), ['unchanged', 'constructor']);

  const blocked = await jobRun([job('constructor', 'write=other.txt', [])]);
  assert.deepEqual(blocked, { code: 1, jobs: [['constructor', ...outside('other.txt')]] });
  assert.deepEqual(reviews(), ['unchanged', 'constructor'], 'a blocked write must not reach review');
});
