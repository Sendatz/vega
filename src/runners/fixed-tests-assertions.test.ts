import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
import { FixedTestAssertionError, FixedTestError } from './fixed-tests.js';
import { cases, green, red, reply, setup, tap, type Replies } from './fixed-tests.test.fixture.js';
import { workspaceDigest as sha256 } from './repro-root.test.fixture.js';

test('runFixedTests reports both outcomes when the head fails assertions', async (t) => {
  const { calls, run } = await setup(t);
  const recorded = (await run()).run.fixedTests;
  const failures: readonly (readonly [readonly string[], readonly string[], string])[] = [
    [['keeps order'], [], 'The existing test failed on the head: keeps order.'],
    [[], ['adds label'], 'The requirement test failed on the head: adds label.'],
    [['keeps order'], cases.requirement,
      'The existing test failed on the head: keeps order. The requirement test failed on the head: adds filter; adds label.'],
  ];
  for (const [existing, requirement, message] of failures) {
    const replies = { existing: reply(cases.existing, existing), requirement: reply(cases.requirement, requirement) };
    const error = await run(replies, { recorded }).then(() => undefined, (reason: unknown) => reason);
    assert.ok(error instanceof FixedTestAssertionError);
    assert.equal(error.message, message);
    assert.equal(calls.length, 2);
    assert.deepEqual(error.results, {
      existing: {
        ...recorded.existing, failed: existing, exitCode: existing.length > 0 ? 1 : 0,
        stdoutDigest: sha256(tap(cases.existing, existing)),
      },
      requirement: {
        ...recorded.requirement, failed: requirement, exitCode: requirement.length > 0 ? 1 : 0,
        stdoutDigest: sha256(tap(cases.requirement, requirement)),
      },
    });
  }
});

test('runFixedTests exposes no outcomes without two complete, matching head reports', async (t) => {
  const { paths, calls, run } = await setup(t);
  const recorded = (await run()).run.fixedTests;
  const existing = reply(cases.existing, ['keeps order']);
  const failed = ['adds label'];
  const plain = async (result: Promise<unknown>, pattern: RegExp, count: number): Promise<void> => {
    await assert.rejects(result, (error: unknown) => {
      assert.ok(error instanceof FixedTestError);
      assert.equal(error instanceof FixedTestAssertionError, false);
      assert.equal('results' in error, false);
      assert.match(error.message, pattern);
      return true;
    });
    assert.equal(calls.length, count);
  };
  const refused: readonly (readonly [Replies, RegExp, number])[] = [
    [{ ...green, existing: reply(['keeps totals', 'renamed'], ['renamed']) }, /existing test failed on the head: renamed/, 1],
    [{ ...green, existing: reply(['keeps totals'], ['keeps totals']) }, /existing test failed on the head: keeps totals/, 1],
    [{ ...green, existing: reply(cases.existing, ['keeps order'], { stdout: Buffer.alloc(0) }) }, /complete report/, 1],
    [{ ...green, existing: reply(cases.existing, ['keeps order'], { exitCode: null, signal: 'SIGKILL' }) }, /stopped by SIGKILL/, 1],
    [{ ...red, existing: reply(['keeps totals', 'renamed']) }, /differ from the base run/, 2],
    [{ existing, requirement: reply(['adds filter', 'renamed']) }, /differ from the base run/, 2],
    [{ existing, requirement: reply(['adds filter', 'renamed'], ['renamed']) }, /requirement test failed on the head: renamed/, 2],
    [{ existing, requirement: reply(cases.requirement, failed, { stdout: Buffer.alloc(0) }) }, /complete report/, 2],
    [{ existing, requirement: reply(cases.requirement, failed, { timedOut: true }) }, /requirement test timed out/, 2],
  ];
  for (const [replies, pattern, count] of refused) await plain(run(replies, { recorded }), pattern, count);
  await plain(run({ ...red, existing }), /existing test failed on the base: keeps order/, 1);
  const editDuringSecond = (): void => {
    if (calls.length === 2) writeFileSync(paths[0], '// edited\n');
  };
  await plain(run({ ...red, existing }, { recorded }, editDuringSecond), /existing test source changed/, 2);
});
