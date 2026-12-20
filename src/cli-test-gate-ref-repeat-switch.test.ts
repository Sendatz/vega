import test from 'node:test';
import { runRepeatedDriftScenario } from './cli-test-gate-ref.test.fixture.js';

test('repeated task run-checks rejects same-tree branch switch during the gate', async (t) => {
  await runRepeatedDriftScenario(t, 'same-tree branch switch');
});
