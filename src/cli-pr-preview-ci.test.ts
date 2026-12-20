import test from 'node:test';
import { CASES, runPreviewCases } from './cli-pr-preview-ci.test.fixture.js';

test('pr check-merge and land check recommend a full merge only with confirmed required CI', async (t) => {
  await runPreviewCases(t, CASES.slice(0, 4));
});
