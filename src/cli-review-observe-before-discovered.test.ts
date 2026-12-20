import test from 'node:test';
import { runObserveRejectionCase } from './cli-review-observe.test.fixture.js';

test('late discovered PR link revokes a task approval when rejection is before', async (t) => {
  await runObserveRejectionCase(t, 'before', 'discovered');
});
