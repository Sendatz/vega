import assert from 'node:assert/strict';

import { existsSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import test from 'node:test';

import { job, outside, posixOnly, setup } from './cli-mission-schedule.test.fixture.js';

test('job-run rejects unusable or repeated run options before dispatch and keeps them off other actions', posixOnly, async (t) => {
  const { run, cache, manifest, events } = await setup(t);
  writeFileSync(manifest, JSON.stringify([job('a', 'write=a.txt')]));
  const rejects = async (message: RegExp, ...args: string[]) => {
    const result = await run('job-run', 'run', '--jobs', manifest, '--builder', 'cheap', '--verifier', 'strong', ...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, message, args.join(' '));
  };
  for (const flag of ['--parallel', '--max-diff-lines']) {
    const once = new RegExp(`${flag} may be given only once`);
    for (const [first, second] of [['2x', '2'], ['2', '2x'], ['2', '2'], ['2x', '2x']]) {
      await rejects(once, `${flag}=${first}`, `${flag}=${second}`);
    }
    await rejects(once, flag, '2x', `${flag}=2`);
    await rejects(once, `${flag}=2x`, flag, '2');
    for (const value of ['0', '-1', '+1', '1.5', '2x', 'junk', '1e1', ' 2', '2 ', '', '9007199254740992']) {
      await rejects(new RegExp(`${flag} must be an integer of at least 1`), `${flag}=${value}`);
    }
    await rejects(new RegExp(`Option '${flag}(?: <value>)?' argument`), flag);
    for (const action of ['prepare', 'run-checks', 'gate', 'finish', 'finalize']) {
      const result = await run('mission', action, flag, '2');
      assert.equal(result.status, 1, action);
      assert.match(result.stderr, new RegExp(`Unknown option '${flag}'`), action);
    }
  }
  assert.deepEqual(events(), []);
  assert.equal(existsSync(join(cache, 'runs')), false);
});

test('job-run enforces --max-diff-lines on the actual diff and preserves ownership checks', posixOnly, async (t) => {
  const { jobRun, reviews } = await setup(t);
  const report = await jobRun([
    job('over', 'write=over.txt:4'),
    job('deletion', 'write=new.txt:3 remove=keep.txt'),
    job('within', 'write=within.txt:3 binary=data.bin'),
    job('outside', 'write=stray.txt', ['owned.txt']),
  ], '--max-diff-lines', '3');

  const over = ['escalate', ['Mission scope budget exceeded', 'changed lines 4 exceed budget 3']];
  assert.equal(report.code, 1);
  assert.deepEqual(report.jobs, [
    ['over', ...over], ['deletion', ...over], ['within', 'approve', []], ['outside', ...outside('stray.txt')],
  ]);
  assert.deepEqual(reviews(), ['within']);
});
