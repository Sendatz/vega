import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { auditTsconfigStrictness } from './core/tsconfig-audit.js';

test('repository tsconfig.json scores 100/100 on tsconfig strictness', () => {
  const audit = auditTsconfigStrictness(fileURLToPath(new URL('..', import.meta.url)));
  assert.deepEqual(audit.missingFlags, []);
  assert.equal(audit.score, 100);
});
