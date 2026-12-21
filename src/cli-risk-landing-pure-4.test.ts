import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { changedSource, fixtureDir, reviewedTask, source, testSource, writeFiles } from './cli-risk-landing.test.fixture.js';

test('an absolute exact protected path rates high and blocks --risk-auto', async (t) => {
  const packDir = await fixtureDir(t, 'svega-risk-pack-');
  const task = await reviewedTask(t, { 'src/secret.ts': source }, async (worktreeRoot, succeed) => {
    const rule = { id: 'secret', pattern: join(worktreeRoot, 'src/secret.ts'), matchMode: 'exact', reason: 'Secrets need review.', enforce: 'default', suggestedCommand: 'ask a maintainer' };
    writeFiles(packDir, {
      'svega-pack.json': JSON.stringify({ version: 1, id: 'secret-pack', name: 'Secret pack', scope: 'personal', guard: { protectedPaths: [rule] } }),
    });
    await succeed('pack', 'add', packDir);
    writeFiles(worktreeRoot, { 'src/secret.ts': changedSource, 'search.test.js': testSource });
  });

  const preview = await task.run('task', 'check-merge', 'task-1', '--risk-auto', '--json');
  assert.equal(preview.code, 1, `${preview.stdout}\n${preview.stderr}`);
  const { risk } = JSON.parse(preview.stdout);
  assert.equal(risk.tier, 'high');
  assert.equal(risk.decision, 'human-review');
  assert.ok(risk.reasons.includes('protected paths changed: src/secret.ts'), preview.stdout);

  const blocked = await task.run('task', 'merge', 'task-1', '--risk-auto', '--json');
  assert.equal(blocked.code, 1, `${blocked.stdout}\n${blocked.stderr}`);
  const report = JSON.parse(blocked.stdout);
  assert.equal(report.result.status, 'blocked');
  assert.deepEqual(report.risk, risk);
  assert.deepEqual(task.ghCalls().filter((call) => call !== 'pr view'), []);
});
