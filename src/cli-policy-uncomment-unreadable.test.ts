import assert from 'node:assert/strict';
import test from 'node:test';
import { blocked, fixture, nonNull, spec, unreadable } from './cli-policy-uncomment.test.fixture.js';

for (const baseline of [true, false]) {
  const suffix = baseline ? 'with a saved baseline' : 'without a saved baseline';

  test(`strict fails closed when a residual assertion has an unreadable base ${suffix}`, async (t) => {
    const { set, strict } = await fixture(t, unreadable, baseline);
    set(spec, Buffer.concat([unreadable, Buffer.from('export const added = 1;\n')]));
    const { error, ...result } = await strict();
    assert.deepEqual(result, { code: 1, mode: 'diff-lines', status: 'error', suppressed: 1, blocking: [] });
    assert.match(error ?? '', /is not exact UTF-8 text/);
  });

  test(`strict does not read the base when every assertion already blocks ${suffix}`, async (t) => {
    const { set, strict } = await fixture(t, unreadable, baseline);
    set(spec, 'export const added = (x?: number) => x!;\n');
    assert.deepEqual(await strict(), blocked(0, `${nonNull}:1:39`));
  });
}
