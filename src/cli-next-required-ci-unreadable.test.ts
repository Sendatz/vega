import test from 'node:test';
import { NEXT_SCENARIOS, runWorkNextScenarios } from './cli-next-required-ci.test.fixture.js';

test('work next withholds merge commands when required CI app or run pages are unreadable', async (t) => {
  await runWorkNextScenarios(t, NEXT_SCENARIOS.slice(4, 6));
});
