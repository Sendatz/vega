import assert from 'node:assert/strict';
import test from 'node:test';

import { runGenericCustomChecks, runGenericTest, type GenericCommandExecutor } from './generic.js';

const stdout = 'TAP version 13\nok 1 - adds\n1..1\n# tests 1\n# pass 1\n# fail 0\n';

const executorReturning = (exitCode: number | null, timedOut: boolean): GenericCommandExecutor =>
  async () => ({ exitCode, stdout, stderr: 'partial diagnostics', timedOut });

async function customCheck(exitCode: number | null, timedOut: boolean) {
  const options = {
    profile: { worktreeRoot: process.cwd() },
    trustStatus: 'trusted',
    policy: { checks: [{ id: 'bounded', command: 'fixture', timeoutMs: 500 }] },
    executor: executorReturning(exitCode, timedOut),
  } as unknown as Parameters<typeof runGenericCustomChecks>[0];
  const [result] = await runGenericCustomChecks(options);
  return result;
}

test('a timed out custom check is not run whatever exit code the executor reports', async () => {
  for (const exitCode of [0, 7, null]) {
    const result = await customCheck(exitCode, true);
    assert.equal(result?.execution, 'not-run');
    assert.match(result?.error ?? '', /timed out[\s\S]*partial diagnostics/);
    assert.deepEqual(result?.findings, []);
  }
});

test('a custom check that did not time out still succeeds on exit zero', async () => {
  const result = await customCheck(0, false);
  assert.equal(result?.execution, 'success');
  assert.equal(result?.error, undefined);
});

test('a timed out test command is an error with a nonzero exit and retained output', async () => {
  for (const [exitCode, expected] of [[0, 1], [7, 7], [null, 1]] as const) {
    const result = await runGenericTest({
      worktreeRoot: process.cwd(),
      mode: 'unit',
      spec: { command: 'fixture' },
      trustStatus: 'trusted',
      executor: executorReturning(exitCode, true),
    });
    assert.equal(result.status, 'error');
    assert.equal(result.exitCode, expected);
    assert.deepEqual(result.execution, { status: 'not-run' });
    assert.equal(result.stdout, stdout);
    assert.equal(result.stderr, 'command timed out\npartial diagnostics');
  }
});
