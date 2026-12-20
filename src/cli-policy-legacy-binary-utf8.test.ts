import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { test } from 'node:test';
import { clean, debt, debtLines, fixture, spec } from './cli-policy-legacy.test.fixture.js';

test('unchanged assertion sites still block without a saved baseline', async (t) => {
  const { set, check, snapshot } = await fixture(t);
  rmSync(snapshot);
  set(spec, debt + clean);
  const result = await check();
  assert.equal(result.code, 1);
  assert.equal(result.suppressed, 0);
  assert.deepEqual(result.blocking.map((entry) => entry.split(':')[0]), Array(51).fill(spec));
});

test('a file marked binary cannot reuse a removed assertion for an added one', async (t) => {
  const { set, check } = await fixture(t);
  set('.gitattributes', '*.ts binary\n');
  const kept = debtLines.slice(1).join('');
  const column = debtLines[0]?.indexOf('!;') ?? 0;

  await t.test('unrelated deletion', async () => {
    set(spec, kept);
    assert.deepEqual(await check(), { code: 0, suppressed: 50, blocking: [], error: undefined });
  });

  await t.test('same assertion removed and added elsewhere', async () => {
    set(spec, kept + debtLines[0]);
    assert.deepEqual(await check(), {
      code: 1, suppressed: 50, blocking: [`${spec}:51:${column + 1}`], error: undefined,
    });
  });
});
