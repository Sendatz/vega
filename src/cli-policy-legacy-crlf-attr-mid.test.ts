import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { test } from 'node:test';
import { added, addedColumn, bangColumn, crlf, debt, debtLines, fixture, spec } from './cli-policy-legacy.test.fixture.js';

test('a CRLF checkout of an LF blob forgives unchanged assertion sites only (eol=crlf attribute part 1b)', async (t) => {
  const { set, check, git, read, snapshot, legacy } = await fixture(t);
  void git;
  void set;
  set('.git/info/attributes', '*.ts text eol=crlf\n');
  rmSync(read.path(spec));
  git('checkout', '--', spec);
  assert.equal(read.text(spec), crlf(debt));
  for (const { name, source, expected } of [
    {
      name: 'new assertion', source: debt + added,
      expected: { code: 1, suppressed: 51, blocking: [`${spec}:52:${addedColumn}`], error: undefined },
    },
    {
      name: 'moved assertion', source: debtLines.slice(1).join('') + debtLines[0],
      expected: { code: 1, suppressed: 50, blocking: [`${spec}:51:${bangColumn}`], error: undefined },
    },
  ]) {
    await t.test(name, async () => {
      set(spec, crlf(source));
      for (const files of [[], ['--files', spec]]) assert.deepEqual(await check(...files), expected);
    });
  }
  assert.equal(readFileSync(snapshot, 'utf8'), legacy);
});
