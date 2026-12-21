import assert from 'node:assert/strict';
import test from 'node:test';
import { CLEAN, EXCEPTED, MANUAL_ONLY, reviewedTask } from './cli-task-exception-risk.test.fixture.js';

test('an exception makes an otherwise automatic landing manual only', async (t) => {
  const s = await reviewedTask(t, EXCEPTED);
  const risk = { tier: 'medium', decision: 'human-review', reasons: ['change is within auto-merge limits', MANUAL_ONLY] };

  const refused = await s.report('merge', 'task-1', '--risk-auto');
  assert.equal(refused.code, 1);
  assert.equal(refused.result?.status, 'blocked');
  assert.match(refused.result.reason, /^Risk policy \(medium\/human-review\).*exception/u);
  assert.deepEqual(refused.risk, risk);
  assert.deepEqual(s.ghCalls(), []);

  const gated = await s.report('check-merge', 'task-1', '--risk-auto');
  assert.equal(gated.code, 1);
  assert.deepEqual(gated.risk, risk);
  assert.match(gated.next, /human review/u);

  const preview = await s.task('check-merge', 'task-1');
  assert.equal(preview.code, 0, preview.stdout + preview.stderr);
  assert.ok(preview.stdout.includes(`Risk: medium (human-review) — change is within auto-merge limits; ${MANUAL_ONLY}`), preview.stdout);

  for (const flags of [['--auto-merge'], ['--risk-auto', '--auto-merge']]) {
    const queued = await s.report('merge', 'task-1', ...flags);
    assert.equal(queued.code, 1);
    assert.match(queued.result?.reason ?? '', /exception/iu);
  }
  assert.equal(s.ghCalls().includes('pr merge'), false);

  const manual = await s.report('merge', 'task-1');
  assert.equal(manual.code, 0);
  assert.equal(s.ghCalls().filter((call) => call === 'pr merge').length, 1);
});

test('a task without an exception keeps its automatic landing', async (t) => {
  const s = await reviewedTask(t, CLEAN);
  const preview = await s.report('check-merge', 'task-1', '--risk-auto');
  assert.equal(preview.code, 0);
  assert.deepEqual(preview.risk, { tier: 'low', decision: 'auto-merge', reasons: ['change is within auto-merge limits'] });
  assert.equal(preview.next, 'svega task merge task-1');

  const merged = await s.report('merge', 'task-1', '--risk-auto');
  assert.equal(merged.code, 0);
  assert.ok(s.ghCalls().includes('pr merge'));
});
