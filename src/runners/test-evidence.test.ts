import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyTestExecution } from './test-evidence.js';

const tap = (counts: { tests: number; pass: number; fail?: number; skipped?: number; cancelled?: number; todo?: number }) => [
  'TAP version 13',
  ...(counts.pass > 0 ? [
    '# Subtest: behavioral case',
    'ok 1 - behavioral case',
    '  ---',
    '  duration_ms: 0.1',
    "  type: 'test'",
    '  ...',
  ] : []),
  '1..1',
  `# tests ${counts.tests}`,
  '# suites 0',
  `# pass ${counts.pass}`,
  `# fail ${counts.fail ?? 0}`,
  `# cancelled ${counts.cancelled ?? 0}`,
  `# skipped ${counts.skipped ?? 0}`,
  `# todo ${counts.todo ?? 0}`,
  '',
].join('\n');

test('classifies TAP pass, skip, failure, and non-execution counts from machine-readable output', () => {
  assert.deepEqual(classifyTestExecution({ exitCode: 0, stdout: tap({ tests: 1, pass: 1 }), stderr: '' }), {
    status: 'success', format: 'tap', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0,
  });
  assert.deepEqual(classifyTestExecution({ exitCode: 0, stdout: tap({ tests: 1, pass: 0, skipped: 1 }), stderr: '' }), {
    status: 'skipped', format: 'tap', total: 1, passed: 0, failed: 0, skipped: 1, cancelled: 0,
  });
  assert.deepEqual(classifyTestExecution({ exitCode: 0, stdout: tap({ tests: 1, pass: 0, todo: 1 }), stderr: '' }), {
    status: 'skipped', format: 'tap', total: 1, passed: 0, failed: 0, skipped: 1, cancelled: 0,
  });
  assert.deepEqual(classifyTestExecution({ exitCode: 0, stdout: tap({ tests: 2, pass: 1, fail: 1 }), stderr: '' }), {
    status: 'failure', format: 'tap', total: 2, passed: 1, failed: 1, skipped: 0, cancelled: 0,
  });
  assert.equal(classifyTestExecution({ exitCode: 0, stdout: tap({ tests: 1, pass: 0, cancelled: 1 }), stderr: '' }).status, 'failure');
});

test('classifies Node spec reporter execution counts and a passing test result', () => {
  const stdout = [
    '✔ calc behavior (0.211167ms)',
    'ℹ tests 1',
    'ℹ suites 0',
    'ℹ pass 1',
    'ℹ fail 0',
    'ℹ cancelled 0',
    'ℹ skipped 0',
    'ℹ todo 0',
    'ℹ duration_ms 26.666292',
    '',
  ].join('\n');
  assert.deepEqual(classifyTestExecution({ exitCode: 0, stdout, stderr: '' }), {
    status: 'success', format: 'node-spec', total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0,
  });
});

test('rejects count summaries without a valid executed test result as positive evidence', () => {
  const framedCountsOnly = [
    'TAP version 13',
    '1..1',
    '# tests 1',
    '# suites 0',
    '# pass 1',
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '',
  ].join('\n');
  const unframedCounts = framedCountsOnly.split('\n').slice(2).join('\n');
  for (const stdout of [framedCountsOnly, unframedCounts, `${tap({ tests: 1, pass: 1 })}# fail -1\n`]) {
    assert.equal(classifyTestExecution({ exitCode: 0, stdout, stderr: '' }).status, 'unknown');
  }
});

test('rejects Node file-load fallback results as positive evidence', () => {
  const tapFileFallback = [
    'TAP version 13',
    '# Subtest: no-assertion.mjs',
    'ok 1 - no-assertion.mjs',
    '  ---',
    '  duration_ms: 17.9',
    "  type: 'test'",
    '  ...',
    '1..1',
    '# tests 1',
    '# suites 0',
    '# pass 1',
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '',
  ].join('\n');
  const specFileFallback = [
    '✔ no-assertion.mjs (18.525ms)',
    'ℹ tests 1',
    'ℹ suites 0',
    'ℹ pass 1',
    'ℹ fail 0',
    'ℹ cancelled 0',
    'ℹ skipped 0',
    'ℹ todo 0',
    '',
  ].join('\n');
  for (const stdout of [tapFileFallback, specFileFallback]) {
    assert.equal(classifyTestExecution({ exitCode: 0, stdout, stderr: '' }).status, 'unknown');
  }
});

test('classifies absent, partial, startup, and nonzero command evidence without positive execution', () => {
  assert.deepEqual(classifyTestExecution({ exitCode: 0, stdout: '', stderr: '' }), { status: 'unknown' });
  assert.deepEqual(classifyTestExecution({ exitCode: 1, stdout: '', stderr: '' }), { status: 'failure' });
  assert.deepEqual(classifyTestExecution({ exitCode: 0, stdout: '', stderr: '', startupFailure: 'spawn failed' }), { status: 'not-run' });
  assert.equal(classifyTestExecution({ exitCode: 0, stdout: 'TAP version 13\n# tests 1\n', stderr: '' }).status, 'unknown');
});

test('classifies supported Jest and Vitest execution summaries', () => {
  assert.equal(classifyTestExecution({
    exitCode: 0, stdout: '', stderr: 'Tests:       1 passed, 1 total\n',
  }).status, 'success');
  assert.equal(classifyTestExecution({
    exitCode: 0, stdout: '', stderr: 'Tests:       1 skipped, 1 total\n',
  }).status, 'skipped');
  assert.equal(classifyTestExecution({
    exitCode: 0, stdout: '', stderr: 'Tests:       1 failed, 1 passed, 2 total\n',
  }).status, 'failure');
  assert.equal(classifyTestExecution({
    exitCode: 0, stdout: '      Tests  1 passed (1)\n', stderr: '',
  }).status, 'success');
  assert.equal(classifyTestExecution({
    exitCode: 0, stdout: '      Tests  1 skipped (1)\n', stderr: '',
  }).status, 'skipped');
  assert.equal(classifyTestExecution({
    exitCode: 0, stdout: '      Tests  1 failed | 1 passed (2)\n', stderr: '',
  }).status, 'failure');
});

test('rejects incomplete or contradictory TAP summaries as positive evidence', () => {
  const partial = 'TAP version 13\n# tests 1\n# pass 1\n';
  const bare = '# pass 1\n';
  const contradictory = tap({ tests: 1, pass: 1, skipped: 1 });
  const fragmented = [
    'TAP version 13',
    '# tests 1',
    'noise between count lines',
    '# pass 1',
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '',
  ].join('\n');
  for (const stdout of [partial, bare, contradictory, fragmented]) {
    assert.equal(classifyTestExecution({ exitCode: 0, stdout, stderr: '' }).status, 'unknown');
  }
  assert.equal(classifyTestExecution({
    exitCode: 0,
    stdout: 'TAP version 13\n# tests 1\n# suites 0\n',
    stderr: '# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n',
  }).status, 'unknown');
});

test('rejects incomplete or contradictory Jest and Vitest summaries as positive evidence', () => {
  for (const stdout of [
    'Tests:       1 passed\n',
    'Tests:       2 passed, 1 total\n',
    '      Tests  1 passed\n',
    '      Tests  1 passed | 1 skipped (1)\n',
    'Tests:       1 passed, 1 total, 1 flaky\n',
    '      Tests  1 passed | 1 total (1)\n',
  ]) {
    assert.equal(classifyTestExecution({ exitCode: 0, stdout, stderr: '' }).status, 'unknown');
  }
});

test('failure evidence dominates passing, duplicate, and mixed reporter summaries', () => {
  assert.equal(classifyTestExecution({
    exitCode: 0,
    stdout: 'Tests:       1 passed, 1 total\nTests:       1 failed, 1 total\n',
    stderr: '',
  }).status, 'failure');
  assert.equal(classifyTestExecution({
    exitCode: 0,
    stdout: `${tap({ tests: 1, pass: 1 })}Tests:       1 failed, 1 total\n`,
    stderr: '',
  }).status, 'failure');
  assert.equal(classifyTestExecution({
    exitCode: 0,
    stdout: `${tap({ tests: 1, pass: 1 })}${tap({ tests: 1, pass: 0, skipped: 1 })}`,
    stderr: '',
  }).status, 'unknown');
});

test('duplicate consistent summaries do not multiply execution counts', () => {
  const output = tap({ tests: 2, pass: 1, skipped: 1 });
  assert.deepEqual(classifyTestExecution({ exitCode: 0, stdout: `${output}${output}`, stderr: '' }), {
    status: 'success', format: 'tap', total: 2, passed: 1, failed: 0, skipped: 1, cancelled: 0,
  });
});

test('counts a passing assertion named after a route but not a file-load result', () => {
  const report = (name: string) => [
    'TAP version 13',
    `# Subtest: ${name}`,
    `ok 1 - ${name}`,
    '1..1',
    '# tests 1',
    '# suites 0',
    '# pass 1',
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '',
  ].join('\n');
  const statusOfName = (name: string) => classifyTestExecution({ exitCode: 0, stdout: report(name), stderr: '' }).status;
  assert.equal(statusOfName('GET /health'), 'success');
  for (const name of ['no-assertion.mjs', 'test/no-assertion.mjs', '/repo/test/empty.test.js', 'test\\empty.test.ts']) {
    assert.equal(statusOfName(name), 'unknown', name);
  }
});

test('accepts the npm script banner before TAP but not other preambles or contradictory counts', () => {
  const banner = '\n> fixture@1.0.0 test\n> node --test --test-reporter=tap assert.test.js\n\n';
  const passing = tap({ tests: 1, pass: 1 });
  const statusOfOutput = (stdout: string) => classifyTestExecution({ exitCode: 0, stdout, stderr: '' }).status;
  assert.equal(statusOfOutput(`${banner}${passing}`), 'success');
  assert.equal(statusOfOutput(`${banner.replaceAll('\n', '\r\n')}${passing}`), 'success');
  for (const stdout of [
    `garbage\n${passing}`,
    `${banner}garbage\n${passing}`,
    `> fixture@1.0.0 test\n${passing}`,
    `${banner}${tap({ tests: 1, pass: 1, skipped: 1 })}`,
    `${banner}${passing}# fail -1\n`,
  ]) {
    assert.equal(statusOfOutput(stdout), 'unknown', stdout);
  }
});
