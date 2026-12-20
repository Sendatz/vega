import test from 'node:test';
import { NEXT_SCENARIOS, runWorkNextScenarios } from './cli-next-required-ci.test.fixture.js';

test('work next handles unreadable repositories, queued tasks, and missing pull requests without API reads', async (t) => {
  await runWorkNextScenarios(t, NEXT_SCENARIOS.slice(8));
});
