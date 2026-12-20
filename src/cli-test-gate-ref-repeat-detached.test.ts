import test from 'node:test';
import { runRepeatedDriftScenario } from './cli-test-gate-ref.test.fixture.js';

test('repeated task run-checks rejects detached HEAD during the gate', async (t) => {
  await runRepeatedDriftScenario(t, 'detached HEAD');
});
