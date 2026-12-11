import assert from 'node:assert/strict';
import test from 'node:test';
import type { PatternCheckDefinition, PolicyPackManifest } from '../types.js';
import { backtestPatternRule, promoteVerifiedPatternRule, type PatternBacktestSample } from './pattern-rule-backtest.js';

const rule: PatternCheckDefinition = {
  id: 'no-eval',
  pattern: '\\beval\\s*\\(',
  isRegex: true,
  files: '*.ts',
  reason: 'Avoid eval',
};
const bad: PatternBacktestSample = { file: 'src/bad.ts', content: 'const a = 1;\r\neval(input);\n', expectMatch: true };
const good: PatternBacktestSample = { file: 'src/good.ts', content: 'JSON.parse(input);\n', expectMatch: false };
const manifest: PolicyPackManifest = { version: 1, id: 'pack', name: 'Pack', scope: 'org' };

function withRules(...filePatternChecks: PatternCheckDefinition[]): PolicyPackManifest {
  return { ...manifest, filePatternChecks };
}

test('promotes a rule verified against bad and good samples without mutating the input', () => {
  const unrelated: PatternCheckDefinition = { id: 'no-todo', pattern: 'TODO', reason: 'No TODO' };
  const input = withRules(unrelated);

  assert.deepEqual(promoteVerifiedPatternRule(input, rule, [bad, good]).filePatternChecks, [unrelated, rule]);
  assert.deepEqual(input.filePatternChecks, [unrelated]);
  assert.deepEqual(promoteVerifiedPatternRule(manifest, rule, [bad, good]).filePatternChecks, [rule]);
});

test('reports each outcome and only matches files selected by the rule', () => {
  const report = backtestPatternRule(rule, [
    bad,
    good,
    { file: 'src/missed.ts', content: 'run(input);', expectMatch: true },
    { file: 'src/flagged.ts', content: 'eval(input);', expectMatch: false },
    { file: 'docs/readme.md', content: 'eval(input);', expectMatch: false },
  ]);

  assert.deepEqual(report, {
    passed: false,
    truePositives: 1,
    falseNegatives: 1,
    falsePositives: 1,
    trueNegatives: 2,
    failures: [
      { file: 'src/missed.ts', expected: true, actual: false },
      { file: 'src/flagged.ts', expected: false, actual: true },
    ],
  });
});

test('rejects promotion on a false positive', () => {
  const samples = [bad, good, { file: 'src/flagged.ts', content: 'eval(input);', expectMatch: false }];

  assert.throws(() => promoteVerifiedPatternRule(manifest, rule, samples), /0 false negatives, 1 false positives/);
});

test('rejects promotion on a false negative', () => {
  const samples = [bad, good, { file: 'src/missed.ts', content: 'run(input);', expectMatch: true }];

  assert.throws(() => promoteVerifiedPatternRule(manifest, rule, samples), /1 false negatives, 0 false positives/);
});

test('rejects promotion without both a matching and a non-matching sample', () => {
  for (const samples of [[], [bad], [good]]) {
    assert.throws(() => promoteVerifiedPatternRule(manifest, rule, samples), /at least one matching and one non-matching/);
  }
});

test('a disabled rule with a malformed regex does not throw and matches nothing', () => {
  const malformed: PatternCheckDefinition = { ...rule, pattern: '(', disabled: true };
  const report = backtestPatternRule(malformed, [bad, good]);

  assert.equal(report.truePositives, 0);
  assert.equal(report.falseNegatives, 1);
  assert.equal(report.trueNegatives, 1);
  assert.throws(() => backtestPatternRule({ ...malformed, disabled: false }, [bad]), /Invalid pattern check regex/);
});

test('skips empty, oversized, and NUL content and overlong lines like the audit does', () => {
  const literal: PatternCheckDefinition = { id: 'marker', pattern: 'MARKER', reason: 'No marker' };
  const matches = (content: string): boolean =>
    backtestPatternRule(literal, [{ file: 'a.ts', content, expectMatch: true }]).passed;
  const filler = 'x\n'.repeat(512 * 1024);

  assert.equal(matches(''), false);
  assert.equal(matches(`MARKER\n${filler}`), false);
  assert.equal(matches(`MARKER\n${'é\n'.repeat(350 * 1024)}`), false);
  assert.equal(matches(`MARKER${'x'.repeat(1024 * 1024 - 'MARKER'.length)}\n`), false);
  assert.equal(matches(`MARKER\n${filler.slice(0, 1024 * 1024 - 'MARKER\n'.length)}`), true);
  assert.equal(matches('MARKER\n\0'), false);
  assert.equal(matches(`MARKER${'x'.repeat(16_384 - 'MARKER'.length + 1)}`), false);
  assert.equal(matches(`MARKER${'x'.repeat(16_384 - 'MARKER'.length)}`), true);
  assert.equal(matches(`${'x'.repeat(16_385)}\nMARKER`), true);
});

test('rejects a candidate whose ID exists with a different definition', () => {
  const input = withRules({ ...rule, reason: 'Different reason' });

  assert.throws(() => promoteVerifiedPatternRule(input, rule, [bad, good]), /already exists with a different definition/);
});

test('rejects conflicting duplicate IDs among unrelated existing rules', () => {
  const first: PatternCheckDefinition = { id: 'no-todo', pattern: 'TODO', reason: 'No TODO' };
  const input = withRules(first, { ...first, pattern: 'FIXME' });

  assert.throws(() => promoteVerifiedPatternRule(input, rule, [bad, good]), /conflicting definitions for pattern check no-todo/);
});

test('returns the manifest unchanged when an identical rule already exists', () => {
  const input = withRules({ ...rule }, { ...rule });

  assert.equal(promoteVerifiedPatternRule(input, rule, [bad, good]), input);
});
