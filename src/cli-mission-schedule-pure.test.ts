import assert from 'node:assert/strict';

import { existsSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import test from 'node:test';

import { job, posixOnly, setup } from './cli-mission-schedule.test.fixture.js';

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

test('job-run skips descendants of a failed dependency without --parallel', posixOnly, async (t) => {
  const { runJobs, events, reviews } = await setup(t);
  const report = await runJobs([
    { ...job('grandchild', 'write=grandchild.txt'), dependsOn: ['child'] },
    { ...job('child', 'write=child.txt'), dependsOn: ['parent'] },
    job('parent', 'write=parent.txt REJECT'),
    job('solo', 'write=solo.txt'),
  ]);

  assert.equal(report.code, 1);
  assert.deepEqual(report.jobs.map(({ jobId, verdict, attempts }) => [jobId, verdict, attempts.length]), [
    ['grandchild', 'escalate', 0], ['child', 'escalate', 0], ['parent', 'escalate', 1], ['solo', 'approve', 1],
  ]);
  assert.deepEqual(report.jobs.slice(0, 2).map(({ summary }) => summary),
    ['Skipped: dependency child did not pass', 'Skipped: dependency parent did not pass']);
  assert.deepEqual(events(), ['start parent', 'end parent', 'start solo', 'end solo']);
  assert.deepEqual(reviews(), ['parent', 'solo']);
});
