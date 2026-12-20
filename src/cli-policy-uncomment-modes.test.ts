import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, nonNull, render, spec, without } from './cli-policy-uncomment.test.fixture.js';

test('standard and full audits do not use the strict diff-lines addition', async (t) => {
  const source = render('  /*', '  */');
  const { set, run } = await fixture(t, without(source), false);
  set(spec, without(source, 2, 4));
  const standard = await run('check', '--preset', 'standard');
  assert.deepEqual([standard.mode, standard.suppressed, standard.blocking],
    ['baseline-fingerprint', 0, [`${nonNull}:2:8`, `${nonNull}:5:8`]]);
  set(spec, 'export const clean = 1;\n');
  set('src/main.ts', 'export const force = (x?: number) => x!;\n');
  const full = await run('nightly-audit', '--preset', 'strict');
  assert.deepEqual([full.mode, full.suppressed, full.blocking], ['diff-lines', 0, [`${nonNull}:1:39`]]);
});
