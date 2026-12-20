import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { test } from 'node:test';
import { bangColumn, clean, crlf, debt, fixture, spec } from './cli-policy-legacy.test.fixture.js';

test('a CRLF checkout of an LF blob forgives unchanged assertion sites only (eol=crlf attribute part 2)', async (t) => {
  const { set, check, git, read, snapshot, legacy } = await fixture(t);
  void git;
  void set;
  set('.git/info/attributes', '*.ts text eol=crlf\n');
  rmSync(read.path(spec));
  git('checkout', '--', spec);
  assert.equal(read.text(spec), crlf(debt));
  const cases = [
    {
      name: 'changed assertion', source: debt.replace('f0(x?: number) { return x!', 'f0(y?: number) { return y!'),
      expected: { code: 1, suppressed: 50, blocking: [`${spec}:1:${bangColumn}`], error: undefined },
    },
    {
      name: 'dropped final newline', source: debt.slice(0, -1),
      expected: { code: 1, suppressed: 50, blocking: [`${spec}:51:${bangColumn + 1}`], error: undefined },
    },
  ];
  for (const { name, source, expected } of cases) {
    await t.test(name, async () => {
      set(spec, crlf(source));
      for (const files of [[], ['--files', spec]]) assert.deepEqual(await check(...files), expected);
    });
  }
  for (const { name, source } of [
    { name: 'mixed line endings', source: crlf(debt) + clean },
    { name: 'lone carriage return', source: `${crlf(debt)}// a\rb\r\n` },
  ]) {
    await t.test(name, async () => {
      set(spec, source);
      const { code, suppressed, blocking } = await check();
      assert.equal(code, 1);
      assert.ok(blocking.length > 0);
      assert.equal((suppressed ?? 0) + blocking.length, 51);
    });
  }
  assert.equal(readFileSync(snapshot, 'utf8'), legacy);
});
