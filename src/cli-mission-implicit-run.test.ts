import assert from 'node:assert/strict';

import { existsSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';

import test from 'node:test';

import { job, posixOnly, setup } from './cli-mission-schedule.test.fixture.js';

import { recordAlarms } from './core/lock-queue.test.fixture.js';

import type { MissionReport } from './runners/mission.js';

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

test('mission accepts both run options when the action is implicit', posixOnly, async (t) => {
  const { run, manifest, events, reviews, proof } = await setup(t);
  writeFileSync(manifest, JSON.stringify([job('a', 'write=a.txt:5')]));
  const result = await run('mission', '--jobs', manifest, '--builder', 'cheap', '--verifier', 'strong',
    '--parallel', '2', '--max-diff-lines=5', '--test-mode', 'unit', '--svega-bin', proof);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(events(), ['start a', 'end a']);

  const rejected = await run('mission', '--jobs', manifest, '--builder', 'cheap', '--verifier', 'strong',
    '--parallel', '0', '--max-diff-lines=5', '--test-mode', 'unit', '--svega-bin', proof);
  assert.match(rejected.stderr, /--parallel must be an integer of at least 1/,
    'implicit run must reject --parallel 0 as not an integer of at least 1');
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.deepEqual(events(), ['start a', 'end a'], 'rejected --parallel 0 must add no events');

  writeFileSync(manifest, JSON.stringify([
    job('b', 'write=b.txt:2 PAIR', ['b.txt']),
    job('c', 'write=c.txt:7 PAIR', ['c.txt']),
  ]));
  const { delays, alarms } = recordAlarms(t);
  const paired = await run('mission', '--jobs', manifest, '--builder', 'cheap', '--verifier', 'strong',
    '--parallel', '2', '--max-diff-lines=5', '--max-fix-rounds', '0', '--json', '--test-mode', 'unit', '--svega-bin', proof);
  assert.equal(paired.status, 1, paired.stderr);
  const report: MissionReport = JSON.parse(paired.stdout);
  assert.deepEqual(report.jobs.map(({ jobId, verdict, attempts, blockingReasons }) =>
    [jobId, verdict, attempts.length, blockingReasons]), [
    ['b', 'approve', 1, []],
    ['c', 'escalate', 1, ['Mission scope budget exceeded', 'changed lines 7 exceed budget 5']],
  ]);
  assert.deepEqual(events().slice(2, 4).sort(), ['start b', 'start c']);
  assert.deepEqual(events().slice(4).sort(), ['end b', 'end c']);
  assert.deepEqual(reviews(), ['a', 'b']);
  t.mock.timers.tick(30_001);
  assert.deepEqual(delays.filter((ms) => ms !== 25), [], 'only the initial queue alarm may be scheduled');
  assert.deepEqual(alarms(), { pending: 0, fired: 0, cancelled: delays.length },
    'every queue alarm must be cancelled once the queue drains');
});
