import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { test } from 'node:test';
import { clean, crlf, debt, fixture, spec } from './cli-policy-legacy.test.fixture.js';

test('a CRLF checkout of an LF blob forgives unchanged assertion sites only (core.autocrlf part 1a)', async (t) => {
  const { set, check, git, read, snapshot, legacy } = await fixture(t);
  void git;
  void set;
  git('config', 'core.autocrlf', 'true');
  rmSync(read.path(spec));
  git('checkout', '--', spec);
  assert.equal(read.text(spec), crlf(debt));
  const passes = { code: 0, suppressed: 51, blocking: [], error: undefined };
  for (const { name, source } of [
    { name: 'unrelated append', source: debt + clean },
    { name: 'shifted lines', source: clean + debt },
  ]) {
    await t.test(name, async () => {
      set(spec, crlf(source));
      for (const files of [[], ['--files', spec]]) assert.deepEqual(await check(...files), passes);
    });
  }
  assert.equal(readFileSync(snapshot, 'utf8'), legacy);
});
