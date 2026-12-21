import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, invoke } from './cli-ext.test.fixture.js';

test('mission prepare --worktree binds to an orchestrator worktree and preserves it on finalize', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(home, '.codex'));
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const external = join(root, 'managed-worktree');
  git('worktree', 'add', '-b', 'feat/managed', external, 'HEAD');
  t.after(() => {
    try { git('worktree', 'remove', '--force', '--', external); } catch {}
    try { git('branch', '-D', '--', 'feat/managed'); } catch {}
  });
  const prepared = await invoke('mission', 'prepare', '--prompt', 'Update readme', '--worktree', external, ...options);
  assert.equal(prepared.code, 0, prepared.stderr);
  const run = JSON.parse(prepared.stdout);
  assert.equal(run.executionMode, 'orchestrator-native');
  assert.equal(run.jobs[0].worktreeOwnership, 'external');
  assert.equal(run.jobs[0].branchName, 'feat/managed');

  const badRun = await invoke('mission', 'run', '--prompt', 'Disallow', '--worktree', external, ...options);
  assert.equal(badRun.code, 1);
  assert.match(badRun.stderr, /--worktree is only supported with job-run prepare/);

  const finalized = await invoke('mission', 'finalize', run.runId, run.jobs[0].jobId,
    '--verdict', 'reject', '--summary', 'Keep external worktree', ...options);
  assert.equal(finalized.code, 0, finalized.stderr);
  assert.match(finalized.stdout, /"branchRetained": true/);
  assert.equal(git('branch', '--list', 'feat/managed').toString().trim(), '+ feat/managed');
});
