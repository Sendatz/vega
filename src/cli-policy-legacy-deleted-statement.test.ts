import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, spec } from './cli-policy-legacy.test.fixture.js';

test('a deleted identical statement never stands in for the old assertion line (commented out statement)', async (t) => {
  const source = [
    'export function render(input?: string) {', '  /*', '  input!.trim();', '  */',
    "  const text = input ?? '';", '  text.trim();', '  input!.trim();', '}',
  ];
  const cases = [
    { name: 'old line deleted too', removed: [2, 4, 7], suppressed: 0 },
    { name: 'old line kept', removed: [2, 4], suppressed: 1 },
  ];
  for (const { name, removed, suppressed } of cases) {
    await t.test(`commented out statement, ${name}`, async (sub) => {
      const { set, check } = await fixture(sub, `${source.join('\n')}\n`);
      set(spec, `${source.filter((_, index) => !removed.includes(index + 1)).join('\n')}\n`);
      for (const files of [[], ['--files', spec]]) {
        assert.deepEqual(await check(...files), {
          code: 1, suppressed, blocking: [`${spec}:2:8`], error: undefined,
        });
      }
    });
  }
});
