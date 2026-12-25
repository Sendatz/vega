import test from 'node:test';

import { job, posixOnly, setup } from './cli-mission-schedule.test.fixture.js';

test('plan-waves and job-run dispatch the same ordered dependency waves', posixOnly, async (t) => {
  const { assertParity } = await setup(t);
  await assertParity([
    { ...job('child', 'inspect'), dependsOn: ['parent'], ownedPaths: ['child.txt'] },
    job('parent', 'inspect', ['parent.txt']),
  ], [['parent'], ['child']]);
});
