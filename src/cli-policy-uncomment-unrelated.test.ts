import assert from 'node:assert/strict';
import test from 'node:test';
import { blocked, fixture, nonNull, render, spec, without } from './cli-policy-uncomment.test.fixture.js';

for (const baseline of [true, false]) {
  const suffix = baseline ? 'with a saved baseline' : 'without a saved baseline';

  test(`strict keeps its previous result for an unrelated deletion ${suffix}`, async (t) => {
    const source = render('  // kept', '  // kept too');
    const { set, strict } = await fixture(t, without(source), baseline);
    set(spec, without(source, 6));
    assert.deepEqual(await strict(), {
      code: 0, mode: 'diff-lines', status: 'pass', suppressed: 2, blocking: [], error: undefined,
    });
    assert.deepEqual(await strict('--files', spec), blocked(0, `${nonNull}:3:8`, `${nonNull}:6:8`));
  });
}
