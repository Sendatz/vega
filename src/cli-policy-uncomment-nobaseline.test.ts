import assert from 'node:assert/strict';
import test from 'node:test';
import { blocked, fixture, nonNull, spec, variants, without } from './cli-policy-uncomment.test.fixture.js';

for (const baseline of [false]) {
  const suffix = baseline ? 'with a saved baseline' : 'without a saved baseline';

  test(`strict blocks an assertion activated by removing only its delimiters ${suffix}`, async (t) => {
    const cases = [
      { name: 'old site retained', removed: [2, 4], suppressed: 1 },
      { name: 'old site removed', removed: [2, 4, 7], suppressed: 0 },
    ];
    for (const variant of variants) {
      for (const { name, removed, suppressed } of cases) {
        const { set, strict } = await fixture(t, without(variant.source), baseline);
        set(spec, without(variant.source, ...removed));
        assert.deepEqual(await strict(), blocked(suppressed, `${nonNull}:2:8`), `${variant.name}, ${name}`);
        const selected = suppressed === 1 ? [`${nonNull}:2:8`, `${nonNull}:5:8`] : [`${nonNull}:2:8`];
        assert.deepEqual(await strict('--files', spec), blocked(0, ...selected), `${variant.name}, ${name}`);
      }
    }
  });
}
