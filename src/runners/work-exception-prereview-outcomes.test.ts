import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultWorkExecutor, type WorkExecutor } from './work.js';
import { NOTE, scenario } from './work-exception-prereview.test.fixture.js';

test('only an exact single answer proves the base of a checked exception', async (t) => {
  const { a, b, checked, observe } = await scenario(t);
  const answer = { exitCode: 0, signal: null, timedOut: false, stdout: `${a}\n`, stderr: '', durationMs: 1 };
  const cases: Readonly<Record<string, Partial<Omit<typeof answer, 'signal'>> & {
    signal?: NodeJS.Signals; stdoutTruncated?: boolean; stderrTruncated?: boolean;
  }>> = {
    error: { exitCode: 128 },
    timeout: { timedOut: true },
    signal: { signal: 'SIGKILL' },
    truncatedOut: { stdoutTruncated: true },
    truncatedErr: { stderrTruncated: true },
    ambiguous: { stderr: "warning: refname 'main' is ambiguous.\n" },
    other: { stdout: `${b}\n` },
    multiple: { stdout: `${a}\n${b}\n` },
    empty: { stdout: '' },
  };
  const replacing = (change: (typeof cases)[string]): WorkExecutor => async (command, args, options) => {
    if (!args.includes('--all')) return defaultWorkExecutor(command, args, options);
    const result = { ...answer, ...change };
    return { ...result, stdout: Buffer.from(result.stdout), stderr: Buffer.from(result.stderr) };
  };
  assert.equal((await observe(checked, { executor: replacing({}) })).result.item.stage, 'checks-passed');
  for (const [label, change] of Object.entries(cases)) {
    const { result } = await observe(checked, { executor: replacing(change) });
    assert.equal(result.item.stage, 'in-progress', label);
    assert.equal(result.changes[0]?.note, NOTE, label);
  }
  const thrown = await observe(checked, {
    executor: async (command, args, options) => {
      if (args.includes('--all')) throw new Error('spawn failed');
      return defaultWorkExecutor(command, args, options);
    },
  });
  assert.equal(thrown.result.changes[0]?.note, NOTE);
});
