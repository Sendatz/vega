import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { added, addedColumn, clean, debt, debtLines, fixture, spec } from './cli-policy-legacy.test.fixture.js';

test('a saved baseline without test findings forgives unchanged assertion sites only (part 1)', async (t) => {
  const { set, check, snapshot, legacy } = await fixture(t, debt, true);

  await t.test('unrelated append', async () => {
    set(spec, debt + clean);
    assert.deepEqual(await check(), { code: 0, suppressed: 51, blocking: [], error: undefined });
  });

  await t.test('shifted lines', async () => {
    set(spec, clean + debt);
    assert.deepEqual(await check(), { code: 0, suppressed: 51, blocking: [], error: undefined });
  });

  await t.test('new assertion', async () => {
    set(spec, debt + added);
    assert.deepEqual(await check(), {
      code: 1, suppressed: 51, blocking: [`${spec}:52:${addedColumn}`], error: undefined,
    });
  });

  await t.test('one removed and one added', async () => {
    set(spec, debtLines.slice(1).join('') + added);
    assert.deepEqual(await check(), {
      code: 1, suppressed: 50, blocking: [`${spec}:51:${addedColumn}`], error: undefined,
    });
  });

  assert.equal(readFileSync(snapshot, 'utf8'), legacy);
});
