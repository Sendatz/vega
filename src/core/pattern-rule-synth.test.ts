import assert from 'node:assert/strict';
import test from 'node:test';
import { synthesizePatternRule } from './pattern-rule-synth.js';
import { validatePolicyPack } from './policy-pack.js';

const base = { id: 'no-eval', pattern: 'eval(', reason: 'Avoid eval' };

function assertPassesPackValidation(rule: ReturnType<typeof synthesizePatternRule>): void {
  assert.doesNotThrow(() => validatePolicyPack({
    version: 1,
    id: 'synth-pack',
    name: 'Synth',
    scope: 'org',
    filePatternChecks: [rule],
  }));
}

test('synthesizes a literal rule that passes pack validation', () => {
  const rule = synthesizePatternRule(base);

  assert.deepEqual(rule, base);
  assertPassesPackValidation(rule);
});

test('synthesizes a regex rule with normalized files and every optional field', () => {
  const rule = synthesizePatternRule({
    ...base,
    pattern: '\\beval\\s*\\(',
    isRegex: true,
    files: ' *.ts ,, *.js ,',
    severity: 'warn',
    suggestedFix: 'Parse structured input instead.',
    ratchetMode: 'diff-lines',
  });

  assert.deepEqual(rule, {
    ...base,
    pattern: '\\beval\\s*\\(',
    isRegex: true,
    files: '*.ts, *.js',
    severity: 'warn',
    suggestedFix: 'Parse structured input instead.',
    ratchetMode: 'diff-lines',
  });
  assertPassesPackValidation(rule);
});

for (const field of ['id', 'reason', 'pattern', 'suggestedFix'] as const) {
  test(`rejects empty or whitespace-only ${field}`, () => {
    for (const value of ['', '   ']) {
      assert.throws(
        () => synthesizePatternRule({ ...base, [field]: value }),
        new RegExp(`${field} must be non-empty`),
      );
    }
  });
}

test('rejects blank or comma-only files', () => {
  for (const files of ['', '   ', ',', ' , ']) {
    assert.throws(() => synthesizePatternRule({ ...base, files }), /files must be non-empty/);
  }
});

test('rejects an invalid regex', () => {
  assert.throws(
    () => synthesizePatternRule({ ...base, pattern: '(', isRegex: true }),
    /Invalid pattern check regex for no-eval/,
  );
});
