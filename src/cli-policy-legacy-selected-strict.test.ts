import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { added, addedColumn, clean, debt, fixture, sibling, spec } from './cli-policy-legacy.test.fixture.js';

test('a saved baseline without test findings forgives unchanged assertion sites only (part 2)', async (t) => {
  const { set, check, audit, snapshot, legacy } = await fixture(t, debt, false);

  await t.test('same filename in another directory', async () => {
    set(spec, debt + clean);
    set(sibling, added);
    assert.deepEqual(await check(), {
      code: 1, suppressed: 51, blocking: [`${sibling}:1:${addedColumn}`], error: undefined,
    });
  });

  await t.test('selected files', async () => {
    set(sibling, clean);
    set(spec, debt);
    assert.deepEqual(await check('--files', spec), { code: 0, suppressed: 51, blocking: [], error: undefined });
    set(spec, debt + added);
    assert.deepEqual(await check('--files', spec), {
      code: 1, suppressed: 51, blocking: [`${spec}:52:${addedColumn}`], error: undefined,
    });
  });

  await t.test('full and strict are not widened', async () => {
    set(spec, clean);
    assert.deepEqual(await audit(), {
      code: 1, suppressed: 0, blocking: ['src/main.ts:1:42'], error: undefined,
    });
    set(spec, debt + added);
    assert.deepEqual((await check('--preset', 'strict')).blocking, [`${spec}:52:${addedColumn}`]);
  });

  assert.equal(readFileSync(snapshot, 'utf8'), legacy);
});
