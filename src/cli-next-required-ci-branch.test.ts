import test from 'node:test';
import { NEXT_SCENARIOS, runWorkNextScenarios } from './cli-next-required-ci.test.fixture.js';

test('work next withholds merge commands when required CI branch list is unreadable or commit head mismatches', async (t) => {
  await runWorkNextScenarios(t, NEXT_SCENARIOS.slice(6, 8));
});
