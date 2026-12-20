import test from 'node:test';
import { original, replacement, runProofScenarios } from './work-proof-command.test.fixture.js';

test('run-checks requires a matching Node test rerun and rejects replacement assertions', async (context) => {
  await runProofScenarios(context, [
    { name: 'matching assertion', spec: original, damage: undefined, passed: true },
    { name: 'replacement assertion', spec: replacement, damage: undefined, passed: false },
  ]);
});
