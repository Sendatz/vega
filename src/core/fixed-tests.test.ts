import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import type { FixedTestPair, FixedTestResult } from '../types.js';
import { isFixedTestPair, sameFixedTests } from './fixed-tests.js';

function report(role: string, digit: string, failed: readonly string[]): FixedTestResult {
  return {
    path: resolve('fixed', `${role}.cjs`),
    sourceDigest: digit.repeat(64),
    names: [`${role} first`, `${role} second`],
    failed,
    exitCode: failed.length > 0 ? 1 : 0,
    stdoutDigest: 'c'.repeat(64),
    stderrDigest: 'd'.repeat(64),
  };
}

function pair(stage: 'base' | 'head'): FixedTestPair {
  return {
    existing: report('existing', 'a', []),
    requirement: report('requirement', 'b', stage === 'base' ? ['requirement first'] : []),
  };
}

function changed(role: keyof FixedTestPair, fields: Record<string, unknown>, stage: 'base' | 'head' = 'base'): unknown {
  const valid = pair(stage);
  return { ...valid, [role]: { ...valid[role], ...fields } };
}

function rejects(values: readonly unknown[], stage: 'base' | 'head' = 'base'): void {
  for (const value of values) assert.equal(isFixedTestPair(value, stage), false, JSON.stringify(value));
}

test('fixed tests accept a red requirement on base and a green pair on head', () => {
  assert.equal(isFixedTestPair(pair('base'), 'base'), true);
  assert.equal(isFixedTestPair(pair('head'), 'head'), true);
  assert.equal(sameFixedTests(pair('base'), pair('head')), true);
});

test('fixed tests reject vacuous red, failing existing tests and failing head tests', () => {
  rejects([
    pair('head'),
    changed('requirement', { exitCode: 0 }),
    changed('requirement', { failed: [] }),
    changed('existing', { exitCode: 1 }),
    changed('existing', { failed: ['existing first'] }),
    changed('existing', { failed: ['existing first'], exitCode: 1 }),
  ]);
  rejects([
    pair('base'),
    changed('requirement', { exitCode: 1 }, 'head'),
    changed('existing', { failed: ['existing first'], exitCode: 1 }, 'head'),
  ], 'head');
});

test('fixed tests reject missing, inherited and wrongly typed fields', () => {
  const valid = pair('base');
  const { stderrDigest, ...incomplete } = valid.existing;
  assert.equal(typeof stderrDigest, 'string');
  rejects([
    null,
    [],
    'report',
    {},
    { existing: valid.existing },
    Object.create(valid),
    { ...valid, existing: incomplete },
    { ...valid, existing: Object.create(valid.existing) },
    changed('existing', { path: 1 }),
    changed('existing', { sourceDigest: 1 }),
    changed('existing', { names: 'existing first' }),
    changed('existing', { failed: {} }),
    changed('existing', { exitCode: '0' }),
  ]);
});

test('fixed tests require canonical cjs paths and nonzero lowercase digests', () => {
  const { existing } = pair('base');
  rejects([
    changed('existing', { path: 'fixed/existing.cjs' }),
    changed('existing', { path: resolve('fixed', 'existing.js') }),
    changed('existing', { path: `${resolve('fixed')}/../fixed/existing.cjs` }),
    changed('existing', { path: resolve('fixed', 'exist\u0000ing.cjs') }),
    changed('requirement', { path: existing.path }),
    changed('requirement', { sourceDigest: existing.sourceDigest }),
  ]);
  for (const field of ['sourceDigest', 'stdoutDigest', 'stderrDigest']) {
    rejects(['0'.repeat(64), 'A'.repeat(64), 'a'.repeat(63), `${'a'.repeat(64)}\n`]
      .map((digest) => changed('existing', { [field]: digest })));
  }
});

test('fixed tests reject sparse, duplicate, unsafe and overlapping case names', () => {
  const unsafe = ['', ' padded', 'padded ', 'a\\b', 'a # skip', 'a\nb', 'a\u0000b', 'a\u0085b', 'a\u2028b', 'a\u2029b', 'a\uFFFDb', 1];
  rejects(unsafe.map((name) => changed('existing', { names: [name] })));
  rejects([
    changed('existing', { names: [] }),
    changed('existing', { names: Array(1) }),
    changed('existing', { names: ['same', 'same'] }),
    changed('existing', { failed: Array(1) }),
    changed('requirement', { failed: ['requirement first', 'requirement first'] }),
    changed('requirement', { failed: ['unknown'] }),
    changed('requirement', { failed: ['constructor'] }),
    changed('existing', { names: ['requirement second'] }),
  ]);
});

test('fixed tests compare full name sets and sources per role regardless of order', () => {
  const labels = ['__proto__', 'constructor', 'toString'];
  const base = changed('existing', { names: labels });
  const head = changed('existing', { names: [...labels].reverse() }, 'head');
  assert.ok(isFixedTestPair(base, 'base'));
  assert.ok(isFixedTestPair(head, 'head'));
  assert.equal(sameFixedTests(base, head), true);
  for (const role of ['existing', 'requirement'] as const) {
    for (const fields of [
      { names: [`${role} first`, `${role} renamed`] },
      { names: [`${role} first`] },
      { names: [`${role} first`, `${role} second`, `${role} third`] },
      { sourceDigest: 'e'.repeat(64) },
      { path: resolve('fixed', 'moved.cjs') },
    ]) {
      const other = changed(role, fields, 'head');
      assert.ok(isFixedTestPair(other, 'head'));
      assert.equal(sameFixedTests(pair('base'), other), false);
    }
  }
});
