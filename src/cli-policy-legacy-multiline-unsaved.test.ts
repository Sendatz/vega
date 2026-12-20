import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { test } from 'node:test';
import { chain, fixture, spec, wide } from './cli-policy-legacy.test.fixture.js';

test('strict blocks a multiline assertion when any of its lines changed (unsaved part 1)', async (t) => {
  const cases = [
    {
      name: 'first line', before: chain, after: chain.replace('previous', 'replacement'),
      blocking: [`${spec}:1:${'export const s = '.length + 1}`],
    },
    {
      name: 'middle line', before: wide, after: wide.replace('find(1)', 'find(2)'),
      blocking: [`${spec}:2:1`],
    },
    {
      name: 'last line', before: chain, after: chain.replace('get', 'take'),
      blocking: [`${spec}:2:${'  .take()'.length + 1}`],
    },
  ];
  for (const { name, before, after, blocking } of cases) {
    await t.test(`${name} without a saved baseline`, async (sub) => {
      const { set, check, snapshot } = await fixture(sub, before);
      rmSync(snapshot);
      set(spec, after);
      for (const files of [[], ['--files', spec]]) {
        assert.deepEqual(await check('--preset', 'strict', ...files), {
          code: 1, suppressed: 0, blocking, error: undefined,
        });
      }
    });
  }
});
