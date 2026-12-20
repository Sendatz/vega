import test from 'node:test';
import { NEXT_SCENARIOS, runWorkNextScenarios } from './cli-next-required-ci.test.fixture.js';

test('work next withholds merge commands when required CI runs are cancelled or absent', async (t) => {
  await runWorkNextScenarios(t, NEXT_SCENARIOS.slice(2, 4));
});
