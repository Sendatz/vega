import test from 'node:test';
import { CASES, runPreviewCases } from './cli-pr-preview-ci.test.fixture.js';

test('pr check-merge and land check hold moved PR heads and unreadable required CI endpoints', async (t) => {
  await runPreviewCases(t, CASES.slice(7));
});
