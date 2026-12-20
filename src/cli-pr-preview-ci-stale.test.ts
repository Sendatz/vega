import test from 'node:test';
import { CASES, runPreviewCases } from './cli-pr-preview-ci.test.fixture.js';

test('pr check-merge and land check hold failed, pending, and foreign-commit required CI runs', async (t) => {
  await runPreviewCases(t, CASES.slice(4, 7));
});
