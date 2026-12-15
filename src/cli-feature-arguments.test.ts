import assert from 'node:assert/strict';
import test from 'node:test';
import { parseFeatureArguments } from './cli-feature-arguments.js';

test('parses verification and comparison arguments', () => {
  assert.deepEqual(parseFeatureArguments(['verify-features', '--pr=42', '--by', 'Reviewer_1', '--cwd', '/tmp/project with spaces', '--json']), {
    action: 'verify-features', prNumber: 42, caller: 'Reviewer_1',
  });
  assert.deepEqual(parseFeatureArguments(['--pr', '7', '--mode=enforce', 'check-features']), {
    action: 'check-features', prNumber: 7, mode: 'enforce',
  });
  const shadow = Object.freeze(['check-features', '--pr', '8', '--mode', 'shadow'] as const);
  assert.deepEqual(parseFeatureArguments(shadow), { action: 'check-features', prNumber: 8, mode: 'shadow' });
  assert.deepEqual(shadow, ['check-features', '--pr', '8', '--mode', 'shadow']);
  assert.deepEqual(parseFeatureArguments(['verify-features', '--pr', '1', '--by', 'Alice', '--base', 'main', '--head', 'feature', '--trunk', 'origin/main', '--home', '/tmp/home']), {
    action: 'verify-features', prNumber: 1, caller: 'Alice',
  });
});

test('rejects malformed, duplicate, unexpected and incompatible arguments', () => {
  const invalid = [
    [],
    ['verify-features', 'check-features', '--pr', '1', '--by', 'Alice'],
    ['verify-features', '--pr', '1', '--by', 'Alice', '--pr', '1'],
    ['verify-features', '--pr=', '--by', 'Alice'],
    ['verify-features', '--pr', '01', '--by', 'Alice'],
    ['verify-features', '--pr', '+1', '--by', 'Alice'],
    ['verify-features', '--pr', '9007199254740992', '--by', 'Alice'],
    ['verify-features', '--pr', '1'],
    ['verify-features', '--pr', '1', '--by', ' Alice'],
    ['verify-features', '--pr', '1', '--by', 'a,b'],
    ['verify-features', '--pr', '1', '--by', '--mode', 'shadow'],
    ['verify-features', '--pr', '1', '--by', 'Alice', '--mode', 'shadow'],
    ['verify-features', '--pr', '1', '--by', 'Alice', '--merge'],
    ['verify-features', '--pr', '1', '--by', 'Alice', '--'],
    ['verify-features', '--pr', '1', '--by', 'Alice', '--json', '--json'],
    ['verify-features', '--pr', '1', '--by', 'Alice', '--json=true'],
    ['verify-features', '--pr', '1', '--by', 'Alice', '--home', '--merge'],
    ['check-features', '--pr', '1', '--mode', 'shadow', '--by', 'Alice'],
    ['check-features', '--pr', '1'],
    ['check-features', '--pr', '1', '--mode', 'audit'],
    ['check-features', '--pr', '1', '--mode', 'shadow', '--mode', 'shadow'],
    ['check-features', '--pr', '1', '--mode', 'shadow', '--cwd', '\u0001'],
    ['check-features', '--pr', '1', '--mode', 'shadow', '--base', ' main'],
  ];
  for (const tokens of invalid) assert.throws(() => parseFeatureArguments(tokens));
});

test('reports sanitized option errors without echoing untrusted tokens', () => {
  for (const [tokens, message] of [
    [['verify-features', '--pr', '-1', '--by', 'Alice'], '--pr requires a value'],
    [['verify-features', '--pr', '1', '--by', '-someone'], '--by requires a value'],
    [['verify-features', '--pr', '1', '--by', 'Alice', '--base', '-b'], '--base requires a value'],
  ] as const) {
    assert.throws(() => parseFeatureArguments(tokens), { message });
  }
  for (const option of ['dry-run', 'merge', 'risk-auto']) {
    assert.throws(
      () => parseFeatureArguments(['verify-features', '--pr', '1', '--by', 'Alice', `--${option}`]),
      { message: `Unsupported feature option --${option}` },
    );
    assert.throws(
      () => parseFeatureArguments(['verify-features', '--pr', '1', '--by', 'Alice', `--${option}=SENSITIVE_SAMPLE`]),
      { message: `Unsupported feature option --${option}` },
    );
  }
  for (const token of ['--made-up SENSITIVE_SAMPLE', '--made-up\nSENSITIVE_SAMPLE']) {
    assert.throws(() => parseFeatureArguments(['verify-features', '--pr', '1', '--by', 'Alice', token]), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes('SENSITIVE_SAMPLE'), false);
      assert.equal(error.message.includes('\n'), false);
      return true;
    });
  }
});
