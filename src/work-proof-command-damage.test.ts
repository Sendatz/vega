import test from 'node:test';
import { original, runProofScenarios } from './work-proof-command.test.fixture.js';

test('run-checks rejects modified or missing red reproduction artifacts', async (context) => {
  await runProofScenarios(context, [
    { name: 'changed red artifact', spec: original, damage: 'changed', passed: false },
    { name: 'missing red artifact', spec: original, damage: 'missing', passed: false },
  ]);
});
