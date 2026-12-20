import test from 'node:test';
import { PREVIEW_SCENARIOS, runCheckMergeScenarios } from './cli-next-required-ci.test.fixture.js';

test('task check-merge holds cancelled and failing required CI runs without mutating state', async (t) => {
  await runCheckMergeScenarios(t, PREVIEW_SCENARIOS.slice(2, 4));
});
