import assert from 'node:assert/strict';
import test from 'node:test';
import { prepare } from './cli-test-gate-ref.test.fixture.js';

for (const drift of ['empty commit', 'same-tree branch switch'] as const) {
  test(`task run-checks rejects ${drift} during the gate`, async (t) => {
    const { fixture, item } = await prepare(t, drift);
    const result = await fixture.run(['task', 'run-checks', 'task-1', '--json']);
    assert.notEqual(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const current = item();
    assert.ok(current);
    assert.equal(current.stage, 'in-progress');
    assert.equal(current.gate, undefined);
    assert.equal(current.activeRun, undefined);
  });
}
