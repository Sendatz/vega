import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const worktreeAssertion = "assert.ok(require('node:fs').statSync('.git').isFile());";

export const configuredUnitTest = `node --test-reporter=tap -e "
  const assert = require('node:assert/strict');
  require('node:test')('configured unit test', () => {
    ${worktreeAssertion}
  });
"`;

export function missionTestBinary(root: string, file?: string, text?: string): string {
  const binary = join(root, 'fixture-runner');
  const assertion = file === undefined
    ? worktreeAssertion
    : `assert.equal(require('node:fs').readFileSync(${JSON.stringify(file)}, 'utf8'), ${JSON.stringify(text)});`;
  writeFileSync(join(root, 'assertion.cjs'), `const assert = require('node:assert/strict');
require('node:test')('Built-in test ran', () => {
  ${assertion}
});
`);
  writeFileSync(binary, '#!/bin/sh\nexec node --test --test-reporter=tap "${0%/*}/assertion.cjs"\n', { mode: 0o700 });
  return binary;
}
