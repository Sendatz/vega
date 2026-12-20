import test from 'node:test';
import { PREVIEW_SCENARIOS, runCheckMergeScenarios } from './cli-next-required-ci.test.fixture.js';

test('task check-merge confirms required CI before suggesting merge on passing or empty rules', async (t) => {
  await runCheckMergeScenarios(t, PREVIEW_SCENARIOS.slice(0, 2));
});
