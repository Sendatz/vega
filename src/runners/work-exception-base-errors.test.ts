import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultWorkExecutor, type WorkExecutor } from './work.js';
import { invalid, scenario } from './work-exception-base.test.fixture.js';

test('an unusable merge base answer invalidates the review', async (t) => {
  const { a, b, observe } = await scenario(t);
  const answer = { exitCode: 0, signal: null, timedOut: false, stdout: `${a}\n`, stderr: '', durationMs: 1 };
  const cases: Readonly<Record<string, Partial<Omit<typeof answer, 'signal'>> & { signal?: NodeJS.Signals; stdoutTruncated?: boolean }>> = {
    error: { exitCode: 128 },
    timeout: { timedOut: true },
    signal: { signal: 'SIGKILL' },
    truncated: { stdoutTruncated: true },
    ambiguous: { stderr: "warning: refname 'main' is ambiguous.\n" },
    multiple: { stdout: `${a}\n${b}\n` },
    empty: { stdout: '' },
    garbage: { stdout: 'main\n' },
  };
  const replacing = (change: (typeof cases)[string]): WorkExecutor => async (command, args, options) => {
    if (command !== 'git' || !args.includes('--all')) return defaultWorkExecutor(command, args, options);
    const result = { ...answer, ...change };
    return { ...result, stdout: Buffer.from(result.stdout), stderr: Buffer.from(result.stderr) };
  };
  assert.equal((await observe('main', replacing({}))).seen.verdictValid?.valid, true);
  for (const [label, change] of Object.entries(cases)) await invalid(observe('main', replacing(change)), label);
  await invalid(observe('main', async (command, args, options) => {
    if (args.includes('--all')) throw new Error('spawn failed');
    return defaultWorkExecutor(command, args, options);
  }), 'throws', /could not prove the verdict carry/);
});

