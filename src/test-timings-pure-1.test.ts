import assert from 'node:assert/strict';
import { chmodSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { passingTest, registerModes, timings } from './test-timings.test.fixture.js';
import type { WorkItem } from './types.js';
import { makeFixture } from './work-cli.test.fixture.js';

test('standalone and task tests append private timings in one repository cache', { skip: process.platform === 'win32' && 'timing logs require O_NOFOLLOW' }, async (t) => {
  const fx = makeFixture(t, {
    'package.json': '{"type":"module"}',
    'app.js': 'export const value = 1;\n',
    'pass.test.mjs': passingTest,
    'fixture.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { value } from './app.js';
test('keep this output private', () => assert.equal(value, 2));`,
  });
  const pack = await registerModes(fx, { behavior: { command: 'node --test fixture.test.mjs' } });
  assert.equal((await fx.run(['trust', 'add-source', pack])).code, 0);
  const path = join(fx.stateDir(), 'test-timings.jsonl');
  const started = Date.now();
  assert.equal((await fx.run(['test', '--mode', 'behavior'])).code, 1);
  assert.equal((await fx.run(['test', '--mode', 'unit', '--file', 'pass.test.mjs'])).code, 0);
  assert.equal(statSync(path).mode & 0o777, 0o600);

  const added = await fx.run(['task', 'add', 'Timing evidence', '--change', '--owner', 'ana', '--json']);
  assert.equal(added.code, 0, added.stderr);
  const { item } = JSON.parse(added.stdout) as { item: WorkItem };
  const worktree = item.binding.worktreeRoot;
  const target = join(worktree, 'app.js');
  writeFileSync(target, 'export const value = 0;\n');
  fx.git(worktree, 'add', 'app.js');
  fx.git(worktree, 'commit', '-m', 'change value');
  const failed = await fx.run(['work', 'run-checks', item.id, '--test-mode', 'behavior', '--json']);
  assert.equal(failed.code, 1, failed.stderr);
  assert.match(failed.stdout, /test:behavior \(exit 1\)/);

  const source = 'export const value = 2;\n';
  writeFileSync(target, source);
  fx.git(worktree, 'add', 'app.js');
  fx.git(worktree, 'commit', '-m', 'fix value');
  const checked = await fx.run(['task', 'run-checks', item.id, '--test-mode', 'behavior', '--json']);
  assert.equal(checked.code, 0, checked.stdout + checked.stderr);

  const rows = timings(path);
  assert.deepEqual(rows.map(({ mode, status }) => [mode, status]), [
    ['behavior', 'fail'], ['unit', 'pass'], ['behavior', 'fail'], ['behavior', 'pass'],
  ]);
  assert.equal(rows[0]?.worktreeId, rows[1]?.worktreeId);
  assert.notEqual(rows[0]?.worktreeId, rows[2]?.worktreeId);
  assert.equal(rows[2]?.worktreeId, rows[3]?.worktreeId);
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), ['durationMs', 'mode', 'status', 'timestamp', 'worktreeId']);
    assert.match(row.worktreeId, /^[0-9a-f]{12}$/);
    assert.ok(Number.isFinite(row.durationMs) && row.durationMs >= 0);
    const at = Date.parse(row.timestamp);
    assert.ok(at >= started && at <= Date.now());
    assert.equal(row.timestamp, new Date(at).toISOString());
  }

  rmSync(path);
  chmodSync(target, 0o600);
  symlinkSync(target, path);
  const blocked = await fx.run(['test', '--mode', 'behavior'], { cwd: worktree });
  assert.equal(blocked.code, 0, blocked.stderr);
  assert.equal(readFileSync(target, 'utf8'), source);
  assert.equal(fx.git(worktree, 'status', '--porcelain'), '');
  assert.equal(fx.git(fx.repo, 'status', '--porcelain'), '');
});
