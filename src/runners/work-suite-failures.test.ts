import assert from 'node:assert/strict';
import test from 'node:test';
import { createWork } from '../core/work.js';
import type { GateReport } from '../types.js';
import { runWorkGate } from './work.js';

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const NOW = '2026-01-01T00:00:00.000Z';
const item = createWork({
  title: 'Record suite failure names', kind: 'change', ownerId: 'worker',
  binding: { ownership: 'vega', worktreeRoot: '/w', branch: 'svega/work-w1', baseRef: 'main', baseSha: BASE },
}, 'w1', NOW);
const report: GateReport = {
  stack: 'generic', worktreeRoot: '/w', baseSha: BASE, status: 'pass', totalDurationMs: 1,
  checks: [{ tool: 'policy', mode: 'diff-lines', status: 'pass', durationMs: 1, blocking: [], suppressedBaselineCount: 0, command: 'policy' }],
};

async function failure(stderr: string, stdout = '') {
  const outcome = await runWorkGate({
    item, headSha: HEAD, baseSha: BASE, policyHash: '1'.repeat(64), now: NOW, testModeName: 'unit',
    snapshot: async () => 'c'.repeat(40), check: async () => report,
    test: async () => ({ mode: 'unit', status: 'fail', exitCode: 1, stdout, stderr }),
  });
  if (outcome.passed) throw new Error('expected a failed gate');
  return outcome.failure;
}

const suite = (path: string, name: string): string => `\nFAIL ${path}:17 — ${name}\nAssertionError: values differ\n    at here\n`;

test('S1 suite failure lines on stderr record their assertion titles for source and built paths', async () => {
  const recorded = await failure(suite('src/core/a.test.ts', 'preserves the old value') + suite('dist/runners/b.test.js', 'keeps — the # dash'));
  assert.deepEqual(recorded.failedTests, ['preserves the old value', 'keeps — the # dash']);
  assert.deepEqual(recorded.failing, ['test:unit (FAIL src/core/a.test.ts:17 — preserves the old value)']);
});

test('S2 TAP names come first and suite names follow them', async () => {
  const recorded = await failure(suite('dist/a.test.js', 'from suite'), 'not ok 1 - known assertion\n');
  assert.deepEqual(recorded.failedTests, ['known assertion', 'from suite']);
});

test('S3 budget, hygiene, directive and other noise lines record nothing', async () => {
  const recorded = await failure([
    'FAIL src/a.test.ts:1 [test-budget/spawnAttempts] — exceeded new-unit spawnAttempts budget: observed 1, allowed 0',
    'FAIL src/a.test.ts:1 [test-hygiene/global-state] — process.env.X (first: src/b.test.ts:2 — y)',
    'FAIL dist/a.test.js:3 — later # TODO', 'FAIL dist/a.test.js:4 — gone # skip', 'FAIL dist/a.test.js:5 — ',
    '  FAIL dist/a.test.js:6 — indented', 'FAIL src/a.ts:7 — not a test file', 'FAIL dist/a.test.js — no line',
    'FAIL dist/a.test.js:8 - plain hyphen', 'Worker shard 1 exited with code=1 signal=null:',
  ].join('\n'));
  assert.equal('failedTests' in recorded, false);
});

test('S4 CRLF line ends are not part of a suite name', async () => {
  const recorded = await failure('\r\nFAIL dist/a.test.js:1 — adds\r\nmessage\r\n');
  assert.deepEqual(recorded.failedTests, ['adds']);
});

test('S5 both streams share one limit of 20 names', async () => {
  const stdout = Array.from({ length: 15 }, (_, index) => `not ok ${index + 1} - tap ${index + 1}`).join('\n');
  const recorded = await failure(Array.from({ length: 10 }, (_, index) => suite('dist/a.test.js', `suite ${index + 1}`)).join(''), stdout);
  assert.equal(recorded.failedTests?.length, 20);
  assert.deepEqual(recorded.failedTests?.slice(14), ['tap 15', 'suite 1', 'suite 2', 'suite 3', 'suite 4', 'suite 5']);
});

test('S6 a suite name is cut to 200 code points without splitting a character', async () => {
  const recorded = await failure(suite('dist/a.test.js', '😀'.repeat(201)));
  assert.deepEqual(recorded.failedTests, ['😀'.repeat(200)]);
});
