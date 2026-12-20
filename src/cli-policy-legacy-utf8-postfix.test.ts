import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { test } from 'node:test';
import { chain, chainColumn, clean, debt, fixture, spec } from './cli-policy-legacy.test.fixture.js';

test('a base source that is not exact UTF-8 fails closed', async (t) => {
  const latin1 = Buffer.from(`// caf\xe9\n${debt}`, 'latin1');
  const { set, check } = await fixture(t, latin1);
  set(spec, Buffer.concat([latin1, Buffer.from(clean)]));
  const result = await check();
  assert.equal(result.code, 1);
  assert.equal(result.suppressed, 0);
  assert.equal(result.blocking.length, 51);
  assert.match(result.error ?? '', /is not exact UTF-8 text/);
});

test('standard keeps the postfix position when only the first line of an assertion changed', async (t) => {
  const { set, check, snapshot } = await fixture(t, chain);
  rmSync(snapshot);
  set(spec, chain.replace('previous', 'replacement'));
  assert.deepEqual((await check()).blocking, [`${spec}:2:${chainColumn}`]);
});

test('strict blocks a multiline template turned into a real call by removing its backticks', async (t) => {
  const call = 'export const trim = (input?: string) => input!\n  .trim();\n';
  const { set, check } = await fixture(t, call.replace('input!', '\x60input!').replace('trim();', 'trim();\x60'));
  set(spec, call);
  for (const files of [[], ['--files', spec]]) {
    assert.deepEqual(await check('--preset', 'strict', ...files), {
      code: 1, suppressed: 0, blocking: [`${spec}:1:${call.indexOf('!\n') + 1}`], error: undefined,
    });
  }
});
