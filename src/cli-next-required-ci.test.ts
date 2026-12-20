import test from 'node:test';
import { NEXT_SCENARIOS, runWorkNextScenarios } from './cli-next-required-ci.test.fixture.js';

test('work next observes confirmed and explicitly empty required CI rules', async (t) => {
  await runWorkNextScenarios(t, NEXT_SCENARIOS.slice(0, 2));
});
