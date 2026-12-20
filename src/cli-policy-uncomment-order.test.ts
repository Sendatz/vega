import assert from 'node:assert/strict';
import test from 'node:test';
import { blocked, fixture, nonNull, render, spec, without } from './cli-policy-uncomment.test.fixture.js';

for (const baseline of [true, false]) {
  const suffix = baseline ? 'with a saved baseline' : 'without a saved baseline';

  test(`strict keeps any findings and existing blockers in source order ${suffix}`, async (t) => {
    const debt = 'export const old = (x: any) => x;\n';
    const source = render('  /*', '  */');
    const { set, strict } = await fixture(t, debt + without(source), baseline);
    set(spec, `${debt}${without(source, 2, 4)}export const added = (x?: any) => x!;\n`);
    for (const files of [[], ['--files', spec]]) {
      assert.deepEqual(await strict(...files), blocked(2,
        `${nonNull}:3:8`, 'ts/no-explicit-any:8:27', `${nonNull}:8:36`));
    }
  });
}
