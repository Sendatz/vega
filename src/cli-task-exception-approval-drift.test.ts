import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { seed } from './cli-task-exception-approval.test.fixture.js';
import { exceptionTargetId } from './core/task-exception-target.js';

test('refuses a changed worktree, base or policy without a write', async (t) => {
  const s = await seed(t);
  await s.fail(s.target);
  const git = (...args: string[]) => s.fx.git(s.worktree, ...args);
  const branch = git('symbolic-ref', '--short', 'HEAD');

  writeFileSync(join(s.worktree, 'untracked.js'), 'x\n');
  await s.refuses('untracked', /uncommitted or untracked/);
  rmSync(join(s.worktree, 'untracked.js'));

  writeFileSync(join(s.worktree, 'app.js'), 'export const v = 2;\n');
  await s.refuses('dirty', /uncommitted or untracked/);
  git('add', 'app.js');
  await s.refuses('staged', /uncommitted or untracked/);
  git('reset', '--hard', 'HEAD');

  git('switch', '-c', 'other');
  await s.refuses('wrong branch', /is not on branch/);
  git('switch', '--detach');
  await s.refuses('detached', /is not on branch/);
  git('switch', branch);

  git('update-ref', 'refs/heads/main', s.middleSha);
  await s.refuses('advanced base', /effective base/);
  const orphan = git('commit-tree', `${s.baseSha}^{tree}`, '-m', 'orphan');
  git('update-ref', 'refs/heads/main', orphan);
  await s.refuses('unprovable base', /effective base/);
  git('update-ref', '-d', 'refs/heads/main');
  await s.refuses('missing base', /effective base/);
  git('update-ref', 'refs/heads/main', s.baseSha);

  const config = await s.fx.run(['config', 'set', 'policy-preset', 'off'], { env: s.env });
  assert.equal(config.code, 0, config.stderr);
  await s.refuses('stale policy', /policy changed/);
  const restored = await s.fx.run(['config', 'set', 'policy-preset', 'strict'], { env: s.env });
  assert.equal(restored.code, 0, restored.stderr);

  git('commit', '--allow-empty', '-m', 'same tree');
  await s.refuses('wrong head', /HEAD changed/);
  git('reset', '--hard', s.headSha);

  await s.fail({ ...s.target, treeSha: 'f'.repeat(40) });
  await s.refuses('wrong tree', /tree changed/, s.flags({ finding: exceptionTargetId({ ...s.target, treeSha: 'f'.repeat(40) }) }));
});
