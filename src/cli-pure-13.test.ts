import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkSource } from './cli-ext.test.fixture.js';

test('check --agent-feedback --json includes agent feedback when the gate fails', async (t) => {
  const result = await checkSource(t, 'export const answer: string = 42;\n', '--agent-feedback', '--json');
  assert.equal(result.code, 1, result.stderr || result.stdout);
  const { agentFeedback } = JSON.parse(result.stdout);
  assert.equal(agentFeedback.status, 'fail');
  assert.deepEqual(agentFeedback.files.map(({ file }: { file: string }) => file), ['index.ts']);
  assert.match(agentFeedback.prompt, /^Fix \d+ findings?:\nindex\.ts\n.*TS2322/);
});

test('check --agent-feedback prints the fix prompt and exits 1 when the gate fails', async (t) => {
  const result = await checkSource(t, 'export const answer: string = 42;\n', '--agent-feedback');
  assert.equal(result.code, 1, result.stderr || result.stdout);
  assert.match(result.stdout, /^Fix \d+ findings?:\nindex\.ts\n.*TS2322/);
});

test('check --agent-feedback --json includes agent feedback when the gate passes', async (t) => {
  const result = await checkSource(t, 'export const answer: number = 42;\n', '--agent-feedback', '--json');
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout).agentFeedback.status, 'pass');
});

test('check --json omits agent feedback without --agent-feedback', async (t) => {
  const failed = await checkSource(t, 'export const answer: string = 42;\n', '--json');
  assert.equal(failed.code, 1, failed.stderr || failed.stdout);
  assert.equal('agentFeedback' in JSON.parse(failed.stdout), false);
  const passed = await checkSource(t, 'export const answer: number = 42;\n', '--json');
  assert.equal(passed.code, 0, passed.stderr || passed.stdout);
  assert.equal('agentFeedback' in JSON.parse(passed.stdout), false);
});

test('check --agent-feedback reports success when the gate passes', async (t) => {
  const result = await checkSource(t, 'export const answer: number = 42;\n', '--agent-feedback');
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.equal(result.stdout, 'All checks passed.\n');
});
