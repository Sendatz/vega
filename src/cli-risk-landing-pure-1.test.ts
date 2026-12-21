import assert from 'node:assert/strict';
import test from 'node:test';
import { changedSource, reviewedTask, source, writeFiles } from './cli-risk-landing.test.fixture.js';

test('change without a test needs human review and --risk-auto blocks before landing calls gh', async (t) => {
  const task = await reviewedTask(t, { 'search.js': source }, (worktree) => {
    writeFiles(worktree, { 'search.js': changedSource });
  });

  const gated = await task.run('task', 'check-merge', 'task-1', '--risk-auto', '--json');
  assert.equal(gated.code, 1, `${gated.stdout}\n${gated.stderr}`);
  assert.match(JSON.parse(gated.stdout).next, /human review/);

  const blocked = await task.run('task', 'merge', 'task-1', '--risk-auto', '--json');
  assert.equal(blocked.code, 1, `${blocked.stdout}\n${blocked.stderr}`);
  const report = JSON.parse(blocked.stdout);
  assert.equal(report.result.status, 'blocked');
  assert.match(report.result.reason, /Risk policy \(medium\/human-review\)/);
  assert.equal(report.risk.decision, 'human-review');
  assert.deepEqual(task.ghCalls().filter((call) => call !== 'pr view'), []);

  const preview = await task.run('task', 'check-merge', 'task-1');
  assert.equal(preview.code, 0, `${preview.stdout}\n${preview.stderr}`);
  assert.match(preview.stdout, /^Risk: medium \(human-review\) — non-doc change without test changes$/m);
  assert.match(preview.stdout, /^next: svega task merge task-1$/m);
  assert.equal(task.ghCalls().includes('pr merge'), false);

  const merged = await task.run('task', 'merge', 'task-1');
  assert.equal(merged.code, 0, `${merged.stdout}\n${merged.stderr}`);
  assert.ok(task.ghCalls().includes('pr merge'));
});
