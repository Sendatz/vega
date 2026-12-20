import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chain, chainColumn, clean, fixture, spec } from './cli-policy-legacy.test.fixture.js';

test('strict blocks a multiline assertion when any of its lines changed (saved part 2)', async (t) => {
  const cases = [
    {
      name: 'first and last lines', before: chain, after: chain.replace('previous', 'replacement').replace('get', 'got'),
      blocking: [`${spec}:2:${chainColumn}`],
    },
    {
      name: 'unrelated lines around', before: clean + chain + clean.replace('ok', 'after'),
      after: clean.replace('1', '2') + chain + clean.replace('ok', 'later'), blocking: [],
    },
  ];
  for (const { name, before, after, blocking } of cases) {
    await t.test(name, async (sub) => {
      const { set, check } = await fixture(sub, before);
      set(spec, after);
      for (const files of [[], ['--files', spec]]) {
        assert.deepEqual(await check('--preset', 'strict', ...files), {
          code: blocking.length === 0 ? 0 : 1, suppressed: blocking.length === 0 ? 1 : 0, blocking, error: undefined,
        });
      }
    });
  }
});
